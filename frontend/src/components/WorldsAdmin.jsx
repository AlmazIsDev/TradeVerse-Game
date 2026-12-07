import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  adminListWorlds, adminCreateWorld, adminUpdateWorld, adminDeleteWorld,
  adminListWorldAccess, adminApproveWorldAccess, adminDenyWorldAccess,
} from '../services/api'

/** Панель заявок доступа одного мира: принять / отклонить. */
function AccessRequests({ world, toast, onChanged }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [requests, setRequests] = useState([])
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try { setRequests(await adminListWorldAccess(world.number)) } catch { /* ignore */ }
  }
  useEffect(() => { if (open) load() }, [open])

  const decide = async (username, approve) => {
    setBusy(true)
    try {
      await (approve ? adminApproveWorldAccess : adminDenyWorldAccess)(world.number, username)
      toast(approve ? t('worldsAdmin.approved', 'Доступ выдан: {{n}}', { n: username }) : t('worldsAdmin.denied', 'Заявка отклонена: {{n}}', { n: username }))
      load()
      onChanged()
    } catch (err) { toast(t('admin.error') + ': ' + err.message, 'error') }
    setBusy(false)
  }

  return (
    <div className="world-requests">
      <button type="button" className="admin-btn" onClick={() => setOpen(v => !v)}>
        📥 {t('worldsAdmin.requests', 'Заявки')} {open ? '▲' : '▼'}
      </button>
      {open && (
        <div className="world-requests-list">
          {requests.length === 0 && <span className="world-requests-empty">{t('worldsAdmin.noRequests', 'Нет заявок')}</span>}
          {requests.map(r => (
            <div key={r.id} className="world-request-row">
              <span className="world-request-name">{r.username}</span>
              <span className="world-request-date">{new Date(r.requested_at).toLocaleString()}</span>
              <button className="admin-btn admin-btn-primary" disabled={busy} onClick={() => decide(r.username, true)}>✓</button>
              <button className="admin-btn admin-btn-danger" disabled={busy} onClick={() => decide(r.username, false)}>✕</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** Вкладка админки «Миры»: создание/редактирование доп-миров с ускоренным временем. */
export default function WorldsAdmin({ toast }) {
  const { t } = useTranslation()
  const [worlds, setWorlds] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({ name: '', scale: '10', starting_balance: '15000', number: '', private: false })
  const [edits, setEdits] = useState({})

  const load = async () => {
    setLoading(true)
    try { setWorlds(await adminListWorlds()) } catch { /* ошибка показывается ниже */ }
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const create = async () => {
    setBusy(true)
    try {
      await adminCreateWorld({
        name: form.name.trim() || undefined,
        scale: parseFloat(form.scale) || 10,
        starting_balance: parseFloat(form.starting_balance) || 15000,
        number: form.number ? parseInt(form.number, 10) : undefined,
        private: form.private,
      })
      setForm({ name: '', scale: '10', starting_balance: '15000', number: '', private: false })
      toast(t('worldsAdmin.created', 'Мир создан'))
      load()
    } catch (err) { toast(t('admin.error') + ': ' + err.message, 'error') }
    setBusy(false)
  }

  const patch = async (number, body) => {
    setBusy(true)
    try {
      await adminUpdateWorld(number, body)
      toast(t('worldsAdmin.saved', 'Сохранено'))
      setEdits(prev => { const n = { ...prev }; delete n[number]; return n })
      load()
    } catch (err) { toast(t('admin.error') + ': ' + err.message, 'error') }
    setBusy(false)
  }

  const remove = async (number) => {
    if (!window.confirm(t('worldsAdmin.deleteConfirm', 'Удалить мир? База мира будет удалена безвозвратно.'))) return
    setBusy(true)
    try {
      await adminDeleteWorld(number)
      toast(t('worldsAdmin.deleted', 'Мир удалён'))
      load()
    } catch (err) { toast(t('admin.error') + ': ' + err.message, 'error') }
    setBusy(false)
  }

  const editOf = (w) => edits[w.number] || {}

  return (
    <div>
      <h3>🌍 {t('worldsAdmin.title', 'Миры')}</h3>
      <p className="admin-section-hint">{t('worldsAdmin.hint', 'Доп-мир — изолированная копия игры с ускоренным временем (×scale). Вывод денег в основной аккаунт идёт по курсу 1:scale.')}</p>

      <div className="admin-add-form">
        <div className="world-form-grid">
          <label className="world-field">
            <span>{t('worldsAdmin.name', 'Название')}</span>
            <input className="admin-input" placeholder={t('worldsAdmin.namePh', 'Необязательно')} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
            <small>{t('worldsAdmin.nameHelp', 'Как мир будет называться для игроков')}</small>
          </label>
          <label className="world-field">
            <span>⏱ {t('worldsAdmin.scale', 'Ускорение времени')}</span>
            <input className="admin-input" type="number" step="0.1" min="0.1" value={form.scale} onChange={e => setForm({ ...form, scale: e.target.value })} />
            <small>{t('worldsAdmin.scaleHelp', '×10 = игровой день за 2,4 часа. Также курс вывода: 1 из мира = scale в основном')}</small>
          </label>
          <label className="world-field">
            <span>💰 {t('worldsAdmin.startBalance', 'Стартовый капитал')}</span>
            <input className="admin-input" type="number" min="0" value={form.starting_balance} onChange={e => setForm({ ...form, starting_balance: e.target.value })} />
            <small>{t('worldsAdmin.startBalanceHelp', 'Сколько получит игрок при первом входе в мир')}</small>
          </label>
          <label className="world-field">
            <span># {t('worldsAdmin.number', 'Номер')}</span>
            <input className="admin-input" type="number" min="1" placeholder={t('worldsAdmin.numberPh', 'Авто')} value={form.number} onChange={e => setForm({ ...form, number: e.target.value })} />
            <small>{t('worldsAdmin.numberHelp', 'Оставь пустым — присвоится следующий свободный')}</small>
          </label>
          <label className="world-field world-field-check">
            <span>🔒 {t('worldsAdmin.private', 'Приватный')}</span>
            <input type="checkbox" checked={form.private} onChange={e => setForm({ ...form, private: e.target.checked })} />
            <small>{t('worldsAdmin.privateHelp', 'Вход только по заявке, которую ты одобряешь вручную')}</small>
          </label>
          <button className="admin-btn admin-btn-primary world-create-btn" onClick={create} disabled={busy}>+ {t('worldsAdmin.create', 'Создать')}</button>
        </div>
      </div>

      {loading ? <div className="loading-state"><div className="spinner" /></div> : worlds.length === 0 ? (
        <div className="worlds-empty">
          <div className="worlds-empty-icon">🌍</div>
          {t('worldsAdmin.emptyHint', 'Создай первый мир — он появится на экране входа у игроков')}
        </div>
      ) : (
        <div className="worlds-table-wrap">
          <table className="worlds-table">
            <thead>
              <tr>
                <th title={t('worldsAdmin.numberHelp', 'Номер мира')}>№</th>
                <th>{t('worldsAdmin.name', 'Название')}</th>
                <th title={t('worldsAdmin.scaleHelp', '×10 = игровой день за 2,4 часа. Также курс вывода: 1 из мира = scale в основном')}>⏱ ×{t('worldsAdmin.scaleShort', 'время')}</th>
                <th title={t('worldsAdmin.startBalanceHelp', 'Сколько получит игрок при первом входе в мир')}>💰 {t('worldsAdmin.startBalance', 'Старт. капитал')}</th>
                <th>{t('worldsAdmin.status', 'Статус')}</th>
                <th>{t('worldsAdmin.access', 'Доступ')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {worlds.map(w => {
                const e = editOf(w)
                return (
                  <tr key={w.number}>
                    <td>{w.number}</td>
                    <td>
                      <input className="admin-input" value={e.name ?? w.name} onChange={ev => setEdits({ ...edits, [w.number]: { ...e, name: ev.target.value } })} />
                    </td>
                    <td>
                      <input className="admin-input" type="number" step="0.1" min="0.1" style={{ width: 80 }} value={e.scale ?? w.scale} onChange={ev => setEdits({ ...edits, [w.number]: { ...e, scale: parseFloat(ev.target.value) } })} />
                    </td>
                    <td>
                      <input className="admin-input" type="number" min="0" style={{ width: 110 }} value={e.starting_balance ?? w.starting_balance} onChange={ev => setEdits({ ...edits, [w.number]: { ...e, starting_balance: parseFloat(ev.target.value) } })} />
                    </td>
                    <td>
                      {w.frozen
                        ? <span className="world-status frozen">❄️ {t('worldsAdmin.frozen', 'Заморожен')}</span>
                        : <span className="world-status active">▶ {t('worldsAdmin.active', 'Активен')}</span>}
                      {w.private && <span className="world-status private" title={t('worldsAdmin.privateHelp', 'Вход только по заявке, которую ты одобряешь вручную')}> 🔒</span>}
                    </td>
                    <td>
                      {w.private && <AccessRequests world={w} toast={toast} onChanged={load} />}
                    </td>
                    <td>
                      <div className="worlds-actions">
                        <button className="admin-btn" onClick={() => patch(w.number, {
                          ...(e.name !== undefined && e.name !== w.name ? { name: e.name } : {}),
                          ...(e.scale !== undefined && e.scale !== w.scale ? { scale: e.scale } : {}),
                          ...(e.starting_balance !== undefined && e.starting_balance !== w.starting_balance ? { starting_balance: e.starting_balance } : {}),
                        })} disabled={busy || !Object.keys(e).length}>{t('common.save', 'Сохранить')}</button>
                        <button className="admin-btn" onClick={() => patch(w.number, { frozen: !w.frozen })} disabled={busy} title={w.frozen ? t('worldsAdmin.unfreeze', 'Возобновить') : t('worldsAdmin.freeze', 'Заморозить')}>
                          {w.frozen ? '▶' : '❄️'}
                        </button>
                        <button className="admin-btn admin-btn-danger" onClick={() => remove(w.number)} disabled={busy}>✕</button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
