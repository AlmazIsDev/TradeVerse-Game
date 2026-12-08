import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import {
  fetchCompanyTasks, submitCompanyTask, fetchProcurementInfo, procureResource,
} from '../services/api'
import { toast } from './Toast'
import { FileText, Send, ShoppingCart, Clock, Check, X, Package } from 'lucide-react'

// Панель обязанностей сотрудника: документ-сверка (clerk) и закупки из бюджета
// компании (procurement). Назначает обязанность владелец в списке сотрудников.
function DutyPanel({ onBalanceChange, onCompanyRefresh }) {
  const { t } = useTranslation()
  const [task, setTask] = useState(null)
  const [history, setHistory] = useState([])
  const [duty, setDuty] = useState(null)
  const [dutyOk, setDutyOk] = useState(true)
  const [streak, setStreak] = useState(0)
  const [values, setValues] = useState({})
  const [proc, setProc] = useState(null)   // информация закупщика
  const [procForm, setProcForm] = useState({ resource: '', qty: '', unitId: '' })
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      const res = await fetchCompanyTasks()
      setTask(res.task)
      setHistory(res.history || [])
      setDuty(res.duty)
      setDutyOk(res.dutyOk !== false)
      setStreak(res.streak || 0)
      if (res.duty === 'procurement') {
        try { setProc(await fetchProcurementInfo()) } catch { setProc(null) }
      } else {
        setProc(null)
      }
    } catch { /* нет компании — панель скрыта */ } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    const h = () => load()
    window.addEventListener('tv:company-refresh', h)
    return () => window.removeEventListener('tv:company-refresh', h)
  }, [load])

  const submit = async () => {
    if (!task) return
    const vals = task.fields.map(f => Number(values[f.key]))
    if (vals.some(v => !(v >= 0))) { toast(t('company.duty.fillAll'), 'error'); return }
    setBusy(true)
    try {
      const res = await submitCompanyTask(task.id, vals)
      if (res.ok) toast(t('company.duty.done'))
      else toast(t('company.duty.failed'), 'error')
      setValues({})
      await load()
      onCompanyRefresh?.()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const procure = async () => {
    const qty = Number(procForm.qty)
    if (!procForm.resource || !procForm.unitId || !(qty > 0)) {
      toast(t('company.duty.procureInvalid'), 'error'); return
    }
    setBusy(true)
    try {
      const res = await procureResource({
        resource: procForm.resource, qty, unitId: procForm.unitId,
      })
      toast(t('company.duty.procured', { total: res.total }))
      setProcForm({ resource: '', qty: '', unitId: '' })
      await load()
      onCompanyRefresh?.()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setBusy(false)
    }
  }

  if (loading) return null
  if (!duty) return null

  return (
    <div className="company-section duty-panel">
      <h3><FileText size={16} /> {t(`company.duty.${duty}`)}</h3>
      <p className="company-note">
        {t('company.duty.status', { streak, ok: dutyOk ? t('company.duty.stateOk') : t('company.duty.stateMiss') })}
        {!dutyOk && <span className="duty-miss-note"> — {t('company.duty.missNote')}</span>}
      </p>

      {duty === 'clerk' && (
        task ? (
          <div className="duty-task">
            <div className="duty-task-head">
              <span>{t('company.duty.taskTitle')}</span>
              {task.expiresAt && (
                <span className="duty-deadline"><Clock size={13} /> {t('company.duty.deadline', {
                  time: new Date(task.expiresAt).toLocaleString(),
                })}</span>
              )}
            </div>
            {task.fields.map(f => (
              <div key={f.key} className="duty-field">
                <label>
                  {t(`company.duty.field.${f.label}`, f.label)}
                  {f.asset ? ` — ${f.asset}` : ''}
                </label>
                <input type="number" min="0" step="any"
                  value={values[f.key] ?? ''}
                  onChange={e => setValues({ ...values, [f.key]: e.target.value })} />
              </div>
            ))}
            <button className="asset-act collect" disabled={busy} onClick={submit}>
              <Send size={14} /> {t('company.duty.submit')}
            </button>
          </div>
        ) : (
          <p className="empty-state">{t('company.duty.noTask')}</p>
        )
      )}

      {duty === 'procurement' && proc && (
        <div className="duty-procurement">
          <p className="company-note">
            {t('company.duty.limitNote', {
              left: proc.leftToday, limit: proc.limit,
            })}
          </p>
          <div className="duty-proc-form">
            <select value={procForm.resource}
              onChange={e => setProcForm({ ...procForm, resource: e.target.value })}>
              <option value="">{t('company.duty.pickResource')}</option>
              {Object.entries(proc.prices).map(([rid, price]) => (
                <option key={rid} value={rid}>
                  {t(`prod.res_${rid}`, rid)} — ${price}
                </option>
              ))}
            </select>
            <select value={procForm.unitId}
              onChange={e => setProcForm({ ...procForm, unitId: e.target.value })}>
              <option value="">{t('company.duty.pickWarehouse')}</option>
              {proc.units.map(u => (
                <option key={u.id} value={u.id}>
                  {u.name} — {u.free} {t('units.kg', 'кг')}
                </option>
              ))}
            </select>
            <input type="number" min="1" step="any" placeholder={t('company.duty.qty')}
              value={procForm.qty}
              onChange={e => setProcForm({ ...procForm, qty: e.target.value })} />
            <button className="asset-act upgrade" disabled={busy} onClick={procure}>
              <ShoppingCart size={14} /> {t('company.duty.procure')}
            </button>
          </div>
        </div>
      )}

      {history.length > 0 && (
        <div className="duty-history">
          {history.map((h, i) => (
            <span key={i} className={`duty-history-item ${h.status}`}>
              {h.status === 'done' ? <Check size={12} /> : <X size={12} />}
              {h.createdAt ? new Date(h.createdAt).toLocaleString() : ''}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

export default DutyPanel
