// ProductionPanel · управление производством: источник (шахта/лесопилка/поле),
// пекарня и склад. Рендерится из MyAssetsTab. Данные: GET /api/production/overview.
// Действия: POST /api/production/{id}/{config,trucks,workers,food,
// sell,haul-now} — см. вызовы в теле файла.

import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, Package, Users, Wheat, Truck, Coins, Info, Loader2, AlertTriangle, Send, RefreshCw } from 'lucide-react'
import {
  fetchProductionOverview, setProductionConfig, setProductionTrucks,
  setProductionWorkers, buyProductionFood,
  sellProductionResource, productionHaulNow,
  setComponentPrice, sellComponents,
} from '../services/api'
import { formatMoney } from './TransactionsPanel'
import { toast } from './Toast'
import Tooltip from './Tooltip'

// Эмодзи ресурсов (res id из backend/resources.py).
const RES_EMOJI = {
  wheat: '🌾', carrot: '🥕', potato: '🥔', sunflower: '🌻', bread: '🍞',
  stone: '🪨', copper: '🟠', silver: '⚪', bronze: '🟤', metal: '⛓️',
  gold: '🟡', diamond: '💎', wood: '🪵', processed_wood: '🪵',
}

const TYPE_LABEL = {
  mine: '⛏️', sawmill: '🪵', field: '🌾', bakery: '🍞', warehouse: '🏬',
}

// Занятость склада в % (для KPI и прогресс-бара).
function storagePct(unit) {
  const used = Object.values(unit?.storage || {}).reduce((sum, qty) => sum + Number(qty || 0), 0)
  return Math.round((used / Math.max(1, unit?.storageCap || 1)) * 100)
}

function ProductionSellRow({ unitId, res, price, value, busy, onChange, onSell, t }) {
  return (
    <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
      <input type="number" min="0" step="0.1" style={{ width: 84 }}
        value={value}
        placeholder={formatMoney(price)}
        title={`${t('prod.sell', 'Продать')} — ${formatMoney(price)} $/${t('units.kg', 'кг')}`}
        onChange={onChange} />
      <button className="farm-btn" disabled={busy} onClick={onSell}>
        {t('prod.sell', 'Продать')}
      </button>
    </span>
  )
}

function ProductionPanel({ unitId, onBack, balance = 0, onBalanceChange }) {
  const { t } = useTranslation()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [workersInput, setWorkersInput] = useState('')
  const [foodQty, setFoodQty] = useState('100')
  const [sellQty, setSellQty] = useState({})
  const [componentPctInput, setComponentPctInput] = useState('')
  const [componentSellQty, setComponentSellQty] = useState('')
  const [tick, setTick] = useState(0)

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const d = await fetchProductionOverview()
      setData(d)
    } catch (e) {
      toast(e?.message || t('common.error', 'Ошибка'), 'error')
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => { load() }, [load])
  // Обновление каждые 20 сек: рейсы фур, приход ресурса.
  useEffect(() => {
    const id = setInterval(() => { setTick(k => k + 1); load(true) }, 20000)
    return () => clearInterval(id)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const unit = data?.units?.find(u => u.id === unitId) || null
  const warehouse = data?.warehouses?.find(w => w.id === unitId) || null
  const trucks = data?.trucks || []
  const prices = data?.prices || {}
  const hireCost = data?.hireWorkerCost || 0
  const salaryPerH = data?.workerSalaryPerH || 0
  // Склад поля (user_fields) — для отображения урожая в панели поля.
  const fieldStore = unit?.category === 'field'
    ? (data?.fields?.find(f => f.id === unit.id)?.storage || {})
    : null

  const runAction = async (fn, okMsg) => {
    setBusy(true)
    try {
      const res = await fn()
      if (res && typeof res.balance === 'number' && onBalanceChange) onBalanceChange(res.balance)
      if (okMsg) toast(okMsg, 'success')
      await load(true)
    } catch (e) {
      toast(e?.message || t('common.error', 'Ошибка'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const saveWorkers = () => {
    const count = Math.max(0, Math.min(unit.maxWorkers, Math.floor(Number(workersInput) || 0)))
    const hired = count - unit.workers
    const msg = hired > 0
      ? t('prod.workersHired', { count, hired, cost: formatMoney(hired * hireCost), defaultValue: `Нанято ${hired} за $${formatMoney(hired * hireCost)}: ${count}/${unit.maxWorkers}` })
      : t('prod.workersSaved', { count, defaultValue: `Работники обновлены: ${count}/${unit.maxWorkers}` })
    return runAction(() => setProductionWorkers(unit.id, count), msg)
  }

  // Список получателей для источника: склады (+ пекарня — для пшеницы,
  // + GPU-завод — металлы и древесина идут в рецепт напрямую).
  const destinationOptions = []
  for (const w of (data?.warehouses || [])) destinationOptions.push(w)
  if (unit && !unit.isBakery) {
    for (const u of (data?.units || [])) {
      if (u.isBakery && unit.resource === 'wheat') destinationOptions.push(u)
      if (u.isGpuPlant) destinationOptions.push(u)
    }
  }

  const inputOptions = []
  if (unit?.isBakery) {
    for (const f of (data?.fields || [])) inputOptions.push({ id: f.id, name: f.name })
    for (const w of (data?.warehouses || [])) inputOptions.push({ id: w.id, name: w.name })
  }

  if (loading) {
    return <div className="farm-panel"><div className="empty-state"><Loader2 size={24} className="spin" /> {t('common.loading', 'Загрузка…')}</div></div>
  }
  if (!unit && !warehouse) {
    return (
      <div className="farm-panel">
        <div className="leaderboard-title-row">
          <button className="asset-interact-btn" onClick={onBack}><ChevronLeft size={16} /> {t('common.back', 'Назад')}</button>
        </div>
        <div className="empty-state"><AlertTriangle size={24} /><p>{t('prod.manage', 'Управление производством')}</p></div>
      </div>
    )
  }

  const name = unit?.name || warehouse.name
  return (
    <div className="farm-panel">
      <div className="source-panel-actions">
        <button className="asset-interact-btn" onClick={onBack}>
          <ChevronLeft size={16} /> {t('common.back', 'Назад')}
        </button>
        {import.meta.env.DEV && (
          <button className="asset-interact-btn source-debug-btn" onClick={() => load()} disabled={busy}>
            <RefreshCw size={14} /> {t('myassets.refreshData', 'Обновить данные')}
          </button>
        )}
      </div>
      <div className="source-panel-title">
        <Package size={22} className="icon" />
        <h2 className="tab-title">{t('prod.manage', 'Управление производством')}: {name}</h2>
      </div>

      {unit && (
        <div className="source-kpi-grid">
          <div className="source-kpi"><span>{t('prod.output')}<Tooltip text={t('prod.outputHelp')} /></span><strong>{unit.outputPerHour || 0}<small>/ч</small></strong></div>
          <div className="source-kpi"><span>{t('prod.workers')}<Tooltip text={t('prod.workersKpiHelp')} /></span><strong>{unit.workers}/{unit.maxWorkers}</strong></div>
          <div className="source-kpi source-kpi-cap"><span>{t('prod.capacity')}<Tooltip text={t('prod.capacityHelp')} /></span>
            <strong>{storagePct(unit)}<small>%</small></strong>
            <div className="source-kpi-bar"><div className="source-kpi-bar-fill"
              style={{ width: `${Math.min(100, storagePct(unit))}%` }}
              data-full={storagePct(unit) >= 90 ? '1' : undefined} /></div>
          </div>
        </div>
      )}

      {warehouse && <WarehouseSections />}

      {unit && (
        <>
          <section className="farm-block">
            <h3><Package size={16} /> {t('prod.storage', 'Хранилище')}</h3>
            <div className="farm-storage-list">
              {Object.entries(unit.storage || {}).length === 0 && Object.entries(fieldStore || {}).length === 0 && (
                <p className="farm-hint"><Info size={12} /> {t('prod.nothingToSell', 'Склад пуст')}</p>
              )}
              {Object.entries(fieldStore || unit.storage || {}).map(([res, qty]) => (
                <StorageRow key={res} res={res} qty={qty} cap={unit.storageCap}
                  price={prices[res] || 0} sellKey={`${unitId}:${res}`} showQuickSell />
              ))}
            </div>
            <p className="farm-price">
              {unit.outputPerHour > 0 && !unit.isBakery && (
                <>{t('market.productionPerHour', 'Производство/ч')}: <b>{unit.outputPerHour}</b></>
              )}
            </p>
          </section>

          <section className="farm-block">
            <h3><Users size={16} /> {t('prod.workers', 'Работники')}</h3>
            <p className="farm-hint"><Info size={12} /> {t('prod.workersHint')}</p>
            <div className="farm-input-row">
              <label>{t('prod.workers')} (0..{unit.maxWorkers}):</label>
              <input type="number" min="0" max={unit.maxWorkers} value={workersInput}
                placeholder={String(unit.workers)}
                onChange={e => setWorkersInput(e.target.value)} />
              <button className="farm-btn" disabled={busy}
                onClick={saveWorkers}>
                {t('common.save', 'Сохранить')}
              </button>
            </div>
            <p className="farm-price">
              {t('prod.efficiency')}: <b>{efficiencyPct(unit)}%</b>
              {unit.employees > 0 && <> · {t('myassets.staff', 'Штат')}: {unit.employees} · {t('myassets.hired', 'Нанято')}: {unit.workers}/{unit.maxWorkers}</>}
            </p>
            <p className="farm-price">
              {t('prod.hireCost', { cost: formatMoney(hireCost), defaultValue: `Наём: $${formatMoney(hireCost)} за работника` })}
              {' · '}{t('prod.salaryPerH', { salary: formatMoney(salaryPerH), defaultValue: `Зарплата: $${formatMoney(salaryPerH)}/ч за работника` })}
              {unit.workers > 0 && <> · {t('prod.payrollNow', 'Сейчас')}: <b>−${formatMoney(unit.workers * salaryPerH)}/ч</b></>}
            </p>
          </section>

          <section className="farm-block">
            <h3><Wheat size={16} /> {t('prod.food', 'Питание работников')}</h3>
            <p className="farm-hint"><Info size={12} /> {t('prod.foodHint')}</p>
            <p className="farm-price">
              {t('prod.foodStock')}: <b>{unit.food} {t('myassets.kg', 'кг')}</b>
              {unit.foodDemandPerH > 0 && <> · −{unit.foodDemandPerH} {t('myassets.kgPerHour', 'кг/ч')}</>}
            </p>
            <div className="farm-input-row">
              <label>{t('prod.foodBuy')} ({t('myassets.kg', 'кг')}):</label>
              <input type="number" min="1" value={foodQty} onChange={e => setFoodQty(e.target.value)} />
              <button className="farm-btn" disabled={busy}
                onClick={() => runAction(() => buyProductionFood(unit.id, Math.max(1, Math.floor(Number(foodQty) || 0))), t('prod.foodBuy'))}>
                {t('common.buy', 'Купить')}
              </button>
            </div>
            <p className="farm-price">
              ${formatMoney(prices.bread || 0)}{t('myassets.perKg', '/кг')} · {t('common.total', 'Итого')}: <b className="up">${formatMoney((Math.floor(Number(foodQty)) || 0) * (prices.bread || 0))}</b>
            </p>
          </section>

          {unit.isGpuPlant && (
            <section className="farm-block">
              <h3><Package size={16} /> {t('prod.components', 'Компоненты')}</h3>
              <p className="farm-hint"><Info size={12} /> {t('prod.componentsHint', 'Цена за компонент — % от базовой цены. Шаг кнопок ±5%.')}</p>
              <p className="farm-price">
                {t('prod.componentsStock', 'На складе')}: <b>{Number(unit.storage?.component || 0)}</b>
                {' · '}{t('prod.componentPrice', 'Цена')}: <b>{unit.componentPricePct}%</b>
                {' · '}<b>${formatMoney(unit.componentUnitPrice || 0)}</b>
              </p>
              <div className="farm-input-row">
                <button className="farm-btn" disabled={busy || unit.componentPricePct <= 50}
                  onClick={() => runAction(() => setComponentPrice(unit.id, Math.max(50, unit.componentPricePct - 5)))}>−5%</button>
                <input type="number" min="50" max="200" step="1" value={componentPctInput}
                  placeholder={String(unit.componentPricePct)}
                  onChange={e => setComponentPctInput(e.target.value)} />
                <button className="farm-btn" disabled={busy}
                  onClick={() => {
                    const pct = Math.max(50, Math.min(200, Number(componentPctInput) || 0))
                    if (!pct) return
                    runAction(() => setComponentPrice(unit.id, pct), t('prod.componentPriceSaved', 'Цена сохранена'))
                    setComponentPctInput('')
                  }}>{t('common.save', 'Сохранить')}</button>
                <button className="farm-btn" disabled={busy || unit.componentPricePct >= 200}
                  onClick={() => runAction(() => setComponentPrice(unit.id, Math.min(200, unit.componentPricePct + 5)))}>+5%</button>
              </div>
              <div className="farm-input-row">
                <label>{t('prod.sellQty', 'Продать, шт.')}:</label>
                <input type="number" min="1" value={componentSellQty}
                  onChange={e => setComponentSellQty(e.target.value)} />
                <button className="farm-btn primary" disabled={busy || !(Number(unit.storage?.component) > 0)}
                  onClick={() => {
                    const qty = Math.floor(Number(componentSellQty) || 0)
                    if (qty <= 0) return
                    runAction(() => sellComponents(unit.id, qty), t('prod.sell', 'Продано'))
                    setComponentSellQty('')
                  }}>{t('prod.sell', 'Продать')}</button>
              </div>
            </section>
          )}

          {unit.isBakery && (
            <section className="farm-block">
              <h3><Wheat size={16} /> {t('prod.recipe', { consumes: unit.consumesPerHour, produces: unit.outputPerHour })}</h3>
              <p className="farm-hint"><Info size={12} /> {t('prod.inputHint')}</p>
              <div className="farm-input-row">
                <label>{t('prod.input', 'Поставщик пшеницы')}:</label>
                <select value={unit.inputId || ''} disabled={busy}
                  onChange={e => runAction(() => setProductionConfig(unit.id, { inputId: e.target.value || null }))}>
                  <option value="">— {t('common.none', 'нет')} —</option>
                  {inputOptions.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </div>
            </section>
          )}

          {!warehouse && (
            <section className="farm-block">
              <h3><Truck size={16} /> {t('prod.trucks', 'Фуры')}</h3>
              <p className="farm-hint"><Info size={12} /> {t('prod.trucksHint', { max: 5, minutes: data.tripMinutes || 20 })}</p>
              {!unit.isBakery && (
                <div className="farm-input-row">
                  <label>{t('prod.destination', 'Куда возим')}:</label>
                  <select value={unit.destinationId || ''} disabled={busy}
                    onChange={e => runAction(() => setProductionConfig(unit.id, { destinationId: e.target.value || null }))}>
                    <option value="">— {t('common.none', 'нет')} —</option>
                    {destinationOptions.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </div>
              )}
              <p className="farm-price"><b>{t('prod.trucksOutput', 'Фуры на вывоз')}</b></p>
              {trucks.length === 0 && <p className="farm-hint"><Info size={12} /> {t('prod.noTrucks', 'Фуры не назначены')}</p>}
              {trucks.map(tr => (
                <TruckRow key={tr.id} truck={tr} slot="output" unit={unit} />
              ))}
              {unit.isBakery && (
                <>
                  <p className="farm-price" style={{ marginTop: 8 }}><b>{t('prod.trucksInput', 'Фуры на завоз пшеницы')}</b></p>
                  {trucks.map(tr => <TruckRow key={tr.id} truck={tr} slot="input" unit={unit} />)}
                </>
              )}
              <button className="farm-btn primary" disabled={busy || !unit.destinationId}
                onClick={() => runAction(() => productionHaulNow(unit.id), t('prod.haulNow', 'Отправить фуры'))}>
                <Send size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                {t('prod.haulNow', 'Отправить фуры')}
              </button>
              {!unit.destinationId && <p className="farm-hint"><Info size={12} /> {t('prod.noDestination', 'Получатель не выбран')}</p>}
            </section>
          )}
        </>
      )}
    </div>
  )

  // Строка ресурса: имя, количество (с прогресс-баром, если есть cap), продажа.
  function StorageRow({ res, qty, cap, price, sellKey, showQuickSell = false }) {
    const value = sellQty[sellKey] ?? ''
    const pct = cap ? Math.min(100, (Number(qty) / Math.max(1, cap)) * 100) : null
    const sell = fraction => {
      const n = fraction ? Math.floor(Number(qty) * fraction) : Number(value) || 0
      if (n <= 0) return
      runAction(() => sellProductionResource(unitId, res, n), t('prod.sell', 'Продано'))
      setSellQty(s => ({ ...s, [sellKey]: '' }))
    }
    return (
      <div className="farm-storage-row">
        <span className="farm-storage-name">
          <span>{RES_EMOJI[res] || '📦'}</span>
          {t(`prod.res_${res}`, res)}
          {pct != null && (
            <span className="farm-storage-bar"><span className="farm-storage-bar-fill"
              style={{ width: `${pct}%` }} data-full={pct >= 90 ? '1' : undefined} /></span>
          )}
        </span>
        <span className="farm-storage-qty">{qty}{cap ? ` / ${cap}` : ''}</span>
        <span className="farm-storage-actions">
          {showQuickSell && Number(qty) > 0 && (
            <>
              <button className="farm-btn farm-btn-mini" disabled={busy}
                title={t('prod.sellQuarter', 'Продать 25%')}
                onClick={() => sell(0.25)}>25%</button>
              <button className="farm-btn farm-btn-mini" disabled={busy}
                title={t('prod.sellAll', 'Продать всё')}
                onClick={() => sell(1)}>{t('prod.sellAllShort', 'Всё')}</button>
            </>
          )}
          <ProductionSellRow unitId={unitId} res={res} price={price}
            value={value} busy={busy} t={t}
            onChange={e => setSellQty(s => ({ ...s, [sellKey]: e.target.value }))}
            onSell={() => sell(0)} />
        </span>
      </div>
    )
  }

  function TruckRow({ truck, slot }) {
    const assigned = (unit.trucks?.[slot] || []).includes(truck.id)
    const isBusy = !!truck.hauling?.until && new Date(truck.hauling.until) > new Date()
    const toggle = () => {
      const cur = new Set(unit.trucks?.[slot] || [])
      if (cur.has(truck.id)) cur.delete(truck.id)
      else {
        if (cur.size >= 5) { toast(t('prod.trucksHint', { max: 5, minutes: data.tripMinutes }), 'error'); return }
        cur.add(truck.id)
      }
      runAction(() => setProductionTrucks(unit.id, slot, [...cur]))
    }
    return (
      <div className="farm-storage-row">
        <span className="farm-storage-name">🚚 {truck.name} <small>({truck.cargoKg} кг)</small></span>
        <span className="farm-storage-qty">
          {isBusy ? <><Truck size={13} /> {t('prod.truckBusy', 'В рейсе')}</> : ''}
        </span>
        <span className="farm-storage-actions">
          <button className={`farm-btn ${assigned ? 'primary' : ''}`} disabled={busy} onClick={toggle}>
            {assigned ? '✓' : '+'}
          </button>
        </span>
      </div>
    )
  }

  function WarehouseSections() {
    const entries = Object.entries(warehouse.storage || {})
    return (
      <section className="farm-block">
        <h3><Package size={16} /> {t('prod.all', 'Все ресурсы')}</h3>
        <p className="farm-price">
          {t('market.capacity', 'Запас')}: <b>{warehouse.used} / {warehouse.cap}</b>
        </p>
        {entries.length === 0 && (
          <p className="farm-hint"><Info size={12} /> {t('prod.nothingToSell', 'Склад пуст — ждёт поставок от источников')}</p>
        )}
        {entries.map(([res, qty]) => (
          <StorageRow key={res} res={res} qty={qty} price={prices[res] || 0}
            sellKey={`${unitId}:${res}`} />
        ))}
      </section>
    )
  }
}

// Эффективность штата в % (та же формула, что на сервере).
function efficiencyPct(unit) {
  if (!unit || unit.workers <= 0) return 0
  const wf = Math.min(2, unit.workers / Math.max(1, unit.employees || 1))
  const ff = unit.foodDemandPerH > 0 && unit.food < unit.foodDemandPerH ? 0.6 : 1.0
  return Math.round(wf * ff * 100)
}

export default ProductionPanel
