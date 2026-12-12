      import i18n from '../i18n'

const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:20301'

const STORAGE_KEY = 'tradeverse_user'

class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

function getAuthToken() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored) {
      const user = JSON.parse(stored)
      return user.token || null
    }
  } catch { /* ignore */ }
  return null
}

function getRefreshToken() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored) {
      const user = JSON.parse(stored)
      return user.refresh_token || null
    }
  } catch { /* ignore */ }
  return null
}

function saveTokens(accessToken, refreshToken) {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored) {
      const user = JSON.parse(stored)
      user.token = accessToken
      if (refreshToken) user.refresh_token = refreshToken
      localStorage.setItem(STORAGE_KEY, JSON.stringify(user))
    }
  } catch { /* ignore */ }
}

function forceLogout() {
  stopTokenRefresh()
  localStorage.removeItem(STORAGE_KEY)
  window.dispatchEvent(new CustomEvent('auth:force-logout'))
}

/**
 * Разлогин по инициативе пользователя: инвалидируем refresh-токен на сервере
 * (best-effort), затем очищаем локальное состояние. Логаут происходит локально
 * даже если сетевой запрос упал.
 */
async function logoutUser() {
  const refreshToken = getRefreshToken()
  stopTokenRefresh()
  if (refreshToken) {
    try {
      await fetch(`${API_BASE_URL}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      })
    } catch { /* сеть недоступна — всё равно выходим локально */ }
  }
  localStorage.removeItem(STORAGE_KEY)
}

// ── Проактивное обновление access-токена ────────────────────────────────────

const REFRESH_LEEWAY_MS = 2 * 60 * 1000 // обновляем за 2 минуты до exp

let refreshTimer = null
let focusHandlerBound = false

/** Вернуть Unix-время (ms) истечения access-токена или null. */
function getTokenExpiryMs(token) {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2) return null
  try {
    let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    // Восстанавливаем padding для корректного base64
    while (payload.length % 4) payload += '='
    const json = JSON.parse(atob(payload))
    if (typeof json.exp !== 'number') return null
    return json.exp * 1000
  } catch {
    return null
  }
}

/**
 * Обновить access-токен через общий (across-caller) lock и перепланировать
 * следующий проактивный refresh. Используется и таймером, и focus-хендлером —
 * единая точка, чтобы поведение блокировки/повтора не расходилось между ними.
 */
async function refreshAndReschedule() {
  if (!refreshPromise) {
    refreshPromise = refreshAccessToken().finally(() => { refreshPromise = null })
  }
  try {
    await refreshPromise
    scheduleTokenRefresh() // перепланируем после успешного обновления
  } catch { /* refreshAccessToken уже вызвал forceLogout */ }
}

function scheduleTokenRefresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }

  const token = getAuthToken()
  const expMs = getTokenExpiryMs(token)
  if (expMs == null) return

  const delay = Math.max(1000, expMs - Date.now() - REFRESH_LEEWAY_MS)

  refreshTimer = setTimeout(refreshAndReschedule, delay)
}

/** Обновить токен при фокусе, если он истёк или близок к истечению. */
async function onWindowFocus() {
  if (!getRefreshToken()) return
  const expMs = getTokenExpiryMs(getAuthToken())
  // Если exp неизвестен или уже близок к истечению — освежаем немедленно
  if (expMs == null || expMs - Date.now() <= REFRESH_LEEWAY_MS) {
    await refreshAndReschedule()
  }
}

/** Запустить проактивное обновление (вызывать при логине / монтировании). */
function startTokenRefresh() {
  if (!getRefreshToken()) return
  scheduleTokenRefresh()
  if (!focusHandlerBound && typeof window !== 'undefined') {
    window.addEventListener('focus', onWindowFocus)
    focusHandlerBound = true
  }
}

/** Остановить проактивное обновление (вызывать при логауте). */
function stopTokenRefresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
  if (focusHandlerBound && typeof window !== 'undefined') {
    window.removeEventListener('focus', onWindowFocus)
    focusHandlerBound = false
  }
}

// ── Refresh lock ──────────────────────────────────────────────────────────
let refreshPromise = null

async function refreshAccessToken() {
  const refreshToken = getRefreshToken()
  if (!refreshToken) {
    forceLogout()
    throw new ApiError(i18n.t('errors.sessionExpired'), 401)
  }

  try {
    const response = await fetch(`${API_BASE_URL}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    })

    if (!response.ok) {
      forceLogout()
      throw new ApiError(i18n.t('errors.sessionExpired'), 401)
    }

    const data = await response.json()
    saveTokens(data.token, data.refresh_token)
    // Перепланируем проактивный refresh под новый exp (страховка для 401-пути)
    scheduleTokenRefresh()
    return data.token
  } catch (err) {
    if (err instanceof ApiError) throw err
    forceLogout()
    throw new ApiError(i18n.t('errors.sessionRefreshFailed'), 401)
  }
}

async function request(endpoint, options = {}) {
  const url = `${API_BASE_URL}${endpoint}`

  // Автоматически добавляем JWT- заголовок Authorization
  const token = getAuthToken()
  const authHeaders = {}
  if (token) {
    authHeaders['Authorization'] = `Bearer ${token}`
  }

  // Для FormData (загрузка файлов, напр. аватар) НЕ проставляем Content-Type —
  // браузер сам подставит правильный multipart/form-data с boundary.
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData
  const config = {
    headers: {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...authHeaders,
      ...options.headers,
    },
    ...options,
  }

  try {
    const response = await fetch(url, config)

    // ── 401 retry ────────────────────────────────────────────────────────
    if (response.status === 401 && getRefreshToken()) {
      // Блокируем параллельные refresh-запросы
      if (!refreshPromise) {
        refreshPromise = refreshAccessToken().finally(() => { refreshPromise = null })
      }
      const newToken = await refreshPromise

      // Повторяем оригинальный запрос с новым access-токеном
      const retryConfig = {
        ...config,
        headers: {
          ...config.headers,
          Authorization: `Bearer ${newToken}`,
        },
      }
      const retryResponse = await fetch(url, retryConfig)
      if (!retryResponse.ok) {
        const errorText = await retryResponse.text().catch(() => '')
        throw new ApiError(
          errorText || i18n.t('errors.serverError', { status: retryResponse.status }),
          retryResponse.status
        )
      }
      return await retryResponse.json()
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      // При 401 без refresh-токена автоматически разлогиниваем
      if (response.status === 401 && typeof window !== 'undefined') {
        localStorage.removeItem(STORAGE_KEY)
        window.dispatchEvent(new CustomEvent('auth:unauthorized'))
      }
      let message = raw
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          if (typeof parsed?.detail === 'string') {
            message = parsed.detail
          } else if (Array.isArray(parsed?.detail)) {
            // Ошибки валидации Pydantic: [{ loc, msg, ... }]
            message = parsed.detail.map(e => e.msg).filter(Boolean).join('; ') || raw
          }
        } catch { /* тело не JSON — используем как есть */ }
      }
      throw new ApiError(
        message || i18n.t('errors.serverError', { status: response.status }),
        response.status
      )
    }

    return await response.json()
  } catch (error) {
    if (error instanceof ApiError) throw error
    // Сетевая/transport-ошибка (TypeError: Failed to fetch, ECONNREFUSED,
    // обрыв во время dev-reload, CORS preflight abort и т.п.). Добавляем
    // endpoint и причину — иначе в UI видно только общее «проверьте
    // подключение» и непонятно, что именно отвалилось.
    const cause = error?.message || error?.name || 'network error'
    throw new ApiError(`${i18n.t('errors.networkError')} (${endpoint}: ${cause})`, 0)
  }
}

export async function fetchClicker() { return request('/api/clicker') }
export async function clickClicker(count = 1) { return request('/api/clicker/click', { method: 'POST', body: JSON.stringify({ count }) }) }
export async function upgradeClicker(id) { return request(`/api/clicker/upgrade/${encodeURIComponent(id)}`, { method: 'POST' }) }
export async function buyClickerMultiplier() { return request('/api/clicker/multiplier', { method: 'POST' }) }
export async function fetchClickerCases() { return request('/api/clicker/cases') }
export async function openClickerCase(caseId) { return request('/api/clicker/cases/open', { method: 'POST', body: JSON.stringify({ case_id: caseId }) }) }
export async function fetchClickerComponentCases() { return request('/api/clicker/component-cases') }
export async function fetchClickerLeaderboard() { return request('/api/clicker/leaderboard') }

export async function fetchStocks() {
  return request('/api/stocks')
}

export async function fetchStock(symbol) {
  return request(`/api/stocks/${encodeURIComponent(symbol)}`)
}

/**
 * История операций текущего пользователя (JWT-scoped).
 * Возвращает { items, total, skip, limit }.
 * @param {{direction?:string, category?:string, search?:string, sort?:string, skip?:number, limit?:number}} opts
 */
export async function fetchTransactions(opts = {}) {
  const params = new URLSearchParams()
  const { direction, category, search, sort, skip, limit, companyId } = opts
  if (direction) params.set('direction', direction)
  if (category) params.set('category', category)
  if (search) params.set('search', search)
  if (sort) params.set('sort', sort)
  if (skip != null) params.set('skip', skip)
  if (limit != null) params.set('limit', limit)
  if (companyId) params.set('companyId', companyId)
  const query = params.toString()
  return request(`/api/account/transactions${query ? `?${query}` : ''}`)
}

/** Аналитика за неделю: доход/расход/изменение капитала/операции/график. */
export async function fetchWeeklyAnalytics(period = 'week') {
  return request(`/api/account/analytics/weekly?period=${encodeURIComponent(period)}`)
}

/** Перевод денег другому игроку по username или номеру карты. */
export async function createTransfer({ recipient, amount, note }) {
  return request('/api/transfers', {
    method: 'POST',
    body: JSON.stringify({ recipient, amount, note }),
  })
}

export async function fetchConfig(key) {
  return request(`/api/config/${encodeURIComponent(key)}`)
}

export async function fetchLeaderboard(limit = 20, sort = 'networth') {
  const params = new URLSearchParams()
  if (limit) params.set('limit', limit)
  if (sort) params.set('sort', sort)
  return request(`/api/leaderboard?${params.toString()}`)
}

/** Рейтинг компаний по собственной стоимости (бюджет + активы компании). */
export async function fetchCompanyLeaderboard(limit = 20) {
  return request(`/api/leaderboard/companies?limit=${limit}`)
}

export async function getUserLevel() {
  return request('/api/user/level')
}

export async function getUserAchievements() {
  return request('/api/user/achievements')
}

export async function toggleCardVisibility() {
  return request('/api/user/card-visibility', { method: 'PATCH' })
}

export async function fetchCurrentUser() {
  return request('/api/user/me')
}

export async function fetchBanStatus() {
  return request('/api/user/ban-status')
}

/** Публичная карточка игрока по id (никнейм, аватар, «о себе», капитал, ачивки). */
export async function fetchPlayerProfile(userId) {
  return request(`/api/user/${encodeURIComponent(userId)}/profile`)
}

/** Сменить никнейм. */
export async function updateProfile(data) {
  return request('/api/user/profile', { method: 'PATCH', body: JSON.stringify(data) })
}

/** Сменить пароль (требует текущий пароль). */
export async function changePassword(data) {
  return request('/api/user/password', { method: 'POST', body: JSON.stringify(data) })
}

/** Установить страну (ISO alpha-2) или сбросить (null). Возвращает { country }. */
export async function updateCountry(country) {
  return request('/api/user/country', { method: 'PATCH', body: JSON.stringify({ country }) })
}

/** Активировать промокод. Возвращает { amount, balance }. */
export async function redeemPromo(code) {
  return request('/api/user/promo/redeem', { method: 'POST', body: JSON.stringify({ code }) })
}

/** Админ: список промокодов. */
export async function adminListPromos() {
  return request('/api/admin/promo')
}

/** Админ: создать промокод (награды: amount, business_slug, badge; срок expires_at; лимит max_uses). */
export async function adminCreatePromo(body) {
  return request('/api/admin/promo', { method: 'POST', body: JSON.stringify(body) })
}

/** Админ: удалить промокод вместе с историей активаций. */
export async function adminDeletePromo(promoId) {
  return request(`/api/admin/promo/${promoId}`, { method: 'DELETE' })
}

/** Обновить описание профиля («о себе»). Возвращает { bio }. */
export async function updateBio(bio) {
  return request('/api/user/bio', { method: 'PATCH', body: JSON.stringify({ bio }) })
}

/** Личная статистика + ачивки для профиля. Возвращает { stats, achievements }. */
export async function fetchMyStats() {
  return request('/api/user/stats')
}

/**
 * Загрузить/сменить аватар. dataUrl — уже сжатое на клиенте изображение
 * (см. SettingsPage: canvas resize → toDataURL), передаётся как обычный JSON
 * (не multipart) и хранится строкой в документе пользователя — без отдельной
 * инфраструктуры файлового хранилища. Возвращает { avatar }.
 */
export async function uploadAvatar(dataUrl) {
  return request('/api/user/avatar', { method: 'PATCH', body: JSON.stringify({ avatar: dataUrl }) })
}

/** Удалить аватар — сброс на инициалы. */
export async function deleteAvatar() {
  return request('/api/user/avatar', { method: 'DELETE' })
}

/** Загрузить/сменить баннер профиля. dataUrl — сжатое на клиенте изображение. Возвращает { banner }. */
export async function uploadBanner(dataUrl) {
  return request('/api/user/banner', { method: 'PATCH', body: JSON.stringify({ banner: dataUrl }) })
}

/** Удалить баннер профиля. */
export async function deleteBanner() {
  return request('/api/user/banner', { method: 'DELETE' })
}

/** Переключить участие в таблице лидеров. */
export async function toggleLeaderboardVisibility() {
  return request('/api/user/leaderboard-visibility', { method: 'PATCH' })
}

export async function adminUpdateUser(userId, data) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminLoginAs(userId) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}/login-as`, { method: 'POST' })
}

export async function adminGetIpGroups(limit = 50) {
  return request(`/api/admin/users/ip-groups?limit=${limit}`)
}

export async function adminGetAuditLog(limit = 100) {
  return request(`/api/admin/audit-log?limit=${limit}`)
}

/** Реестр админ-функций с уровнями (только админ 4 уровня). */
export async function fetchAdminPermissions() {
  return request('/api/admin/permissions')
}

/** Сохранить распределение админ-функций по уровням 1–4. */
export async function updateAdminPermissions(levels) {
  return request('/api/admin/permissions', {
    method: 'POST',
    body: JSON.stringify({ levels }),
  })
}

/** Баны/отстранения игрока: {func: {reason, until}|null} — полный срез. */
export async function adminUpdateUserBans(userId, bans) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}/bans`, {
    method: 'PATCH',
    body: JSON.stringify({ bans }),
  })
}

export async function adminDeleteUser(userId) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
  })
}

/** Сброс пароля игрока администратором. */
export async function adminSetUserPassword(userId, password) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}/password`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  })
}

/** Разлогинить игрока (инвалидация всех refresh-токенов). */
export async function adminLogoutUser(userId) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}/logout`, {
    method: 'POST',
  })
}

/** Все лоты Центрального рынка (модерация): lot_status = active|all|sold|cancelled. */
export async function adminListLots(lotStatus = 'active') {
  return request(`/api/market/lots/admin/all?lot_status=${encodeURIComponent(lotStatus)}`)
}

/** Снять любой лот с продажи (товар остаётся у продавца). */
export async function adminCancelLot(lotId) {
  return request(`/api/market/lots/admin/${encodeURIComponent(lotId)}`, {
    method: 'DELETE',
  })
}

/** Глобальное объявление всем игрокам: {title, message}. */
export async function adminBroadcast(title, message) {
  return request('/api/admin/broadcast', {
    method: 'POST',
    body: JSON.stringify({ title, message }),
  })
}

// ── Техническая поддержка ───────────────────────────────────────────────────
/** Создать обращение: {type: bug|loss|suggestion, description?, lost_item?, method?, time?, suggestion?}. */
export async function createSupportTicket(payload) {
  return request('/api/support/tickets', { method: 'POST', body: JSON.stringify(payload) })
}

/** Мои обращения. */
export async function fetchMySupportTickets() {
  return request('/api/support/tickets')
}

/** Все обращения (админ). */
export async function adminListSupportTickets() {
  return request('/api/admin/support/tickets')
}

/** Добавить сообщение игрока в открытый тикет. */
export async function addSupportMessage(ticketId, payload) {
  return request(`/api/support/tickets/${encodeURIComponent(ticketId)}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

/** Админ: добавить сообщение и/или изменить статус тикета. */
export async function adminUpdateSupportTicket(ticketId, payload) {
  return request(`/api/admin/support/tickets/${encodeURIComponent(ticketId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

// ── Admin: имущество игрока ─────────────────────────────────────────────────

/** Полный список имущества игрока: активы, майнинг-фермы, компания, бизнесы «Крыши города». */
export async function adminFetchUserProperty(userId) {
  return request(`/api/admin/users/${encodeURIComponent(userId)}/property`)
}

export async function adminUpdateAsset(assetId, data) {
  return request(`/api/assets/admin/${encodeURIComponent(assetId)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminDeleteAsset(assetId) {
  return request(`/api/assets/admin/${encodeURIComponent(assetId)}`, { method: 'DELETE' })
}

export async function adminTransferAsset(assetId, toUsername) {
  return request(`/api/assets/admin/${encodeURIComponent(assetId)}/transfer`, {
    method: 'POST',
    body: JSON.stringify({ toUsername }),
  })
}

export async function adminUpdateFarm(farmId, data) {
  return request(`/api/mining/admin/farms/${encodeURIComponent(farmId)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminDeleteFarm(farmId) {
  return request(`/api/mining/admin/farms/${encodeURIComponent(farmId)}`, { method: 'DELETE' })
}

export async function adminTransferFarm(farmId, toUsername) {
  return request(`/api/mining/admin/farms/${encodeURIComponent(farmId)}/transfer`, {
    method: 'POST',
    body: JSON.stringify({ toUsername }),
  })
}

// ── Admin: универсальный редактор БД ────────────────────────────────────────

export async function adminListCollections() {
  return request('/api/admin/db/collections')
}

export async function adminListDocuments(name, opts = {}) {
  const params = new URLSearchParams()
  const { q, skip, limit, sort, order } = opts
  if (q) params.set('q', q)
  if (skip != null) params.set('skip', skip)
  if (limit != null) params.set('limit', limit)
  if (sort) params.set('sort', sort)
  if (order != null) params.set('order', order)
  const query = params.toString()
  return request(`/api/admin/db/collections/${encodeURIComponent(name)}${query ? `?${query}` : ''}`)
}

export async function adminGetDocument(name, docId) {
  return request(`/api/admin/db/collections/${encodeURIComponent(name)}/${encodeURIComponent(docId)}`)
}

export async function adminListTransactions(opts = {}) {
  const params = new URLSearchParams()
  const { q, field, filters, skip, limit, sort, order } = opts
  if (q) params.set('q', q)
  if (field) params.set('field', field)
  if (filters) {
    for (const [key, vals] of Object.entries(filters.include || {})) {
      if (vals.length) params.set(key, vals.join(','))
    }
    for (const [key, vals] of Object.entries(filters.exclude || {})) {
      if (vals.length) params.set('exclude_' + key, vals.join(','))
    }
    const r = filters.ranges || {}
    if (r.timestamp?.from) params.set('ts_from', r.timestamp.from)
    if (r.timestamp?.to) params.set('ts_to', r.timestamp.to)
    if (r.amount?.min !== '' && r.amount?.min != null) params.set('amount_min', r.amount.min)
    if (r.amount?.max !== '' && r.amount?.max != null) params.set('amount_max', r.amount.max)
  }
  if (skip != null) params.set('skip', skip)
  if (limit != null) params.set('limit', limit)
  if (sort) params.set('sort', sort)
  if (order != null) params.set('order', order)
  return request(`/api/admin/transactions?${params.toString()}`)
}

export async function adminTxFilterOptions() {
  return request('/api/admin/transactions/filters')
}

export async function adminCreateDocument(name, doc) {
  return request(`/api/admin/db/collections/${encodeURIComponent(name)}`, {
    method: 'POST',
    body: JSON.stringify(doc),
  })
}

export async function adminUpdateDocument(name, docId, doc) {
  return request(`/api/admin/db/collections/${encodeURIComponent(name)}/${encodeURIComponent(docId)}`, {
    method: 'PATCH',
    body: JSON.stringify(doc),
  })
}

export async function adminDeleteDocument(name, docId) {
  return request(`/api/admin/db/collections/${encodeURIComponent(name)}/${encodeURIComponent(docId)}`, {
    method: 'DELETE',
  })
}

export async function adminUpdateCompany(companyId, data) {
  return request(`/api/company/admin/${encodeURIComponent(companyId)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminDeleteCompany(companyId) {
  return request(`/api/company/admin/${encodeURIComponent(companyId)}`, { method: 'DELETE' })
}

export async function adminTransferCompany(companyId, toUsername) {
  return request(`/api/company/admin/${encodeURIComponent(companyId)}/transfer`, {
    method: 'POST',
    body: JSON.stringify({ toUsername }),
  })
}

export async function adminUpdateBusiness(businessId, data) {
  return request(`/api/cityroof/admin/businesses/${encodeURIComponent(businessId)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminVacateBusiness(businessId) {
  return request(`/api/cityroof/admin/businesses/${encodeURIComponent(businessId)}/vacate`, {
    method: 'POST',
  })
}

export async function adminTransferBusiness(businessId, toUsername) {
  return request(`/api/cityroof/admin/businesses/${encodeURIComponent(businessId)}/transfer`, {
    method: 'POST',
    body: JSON.stringify({ toUsername }),
  })
}

// ── Admin: инвентарь железа и разбор майнинга ────────────────────────────────

/** Полный инвентарь железа игрока: каждая единица и где установлена. */
export async function adminFetchInventory(userId) {
  return request(`/api/mining/admin/inventory/${encodeURIComponent(userId)}`)
}

/** Снять деталь с фермы в инвентарь. */
export async function adminUninstallHardware(hwId) {
  return request(`/api/mining/admin/hardware/${encodeURIComponent(hwId)}/uninstall`, { method: 'POST' })
}

/** Удалить единицу железа (установленная снимается с фермы автоматически). */
export async function adminDeleteHardware(hwId) {
  return request(`/api/mining/admin/hardware/${encodeURIComponent(hwId)}`, { method: 'DELETE' })
}

/** Полный разбор фермы: всё оборудование — в инвентарь. */
export async function adminUninstallFarm(farmId) {
  return request(`/api/mining/admin/farms/${encodeURIComponent(farmId)}/uninstall`, { method: 'POST' })
}

/** Сотрудники компании (для админ-панели). */
export async function adminListCompanyMembers(companyId) {
  return request(`/api/company/admin/${encodeURIComponent(companyId)}/members`)
}

/** Исключить сотрудника из компании. */
export async function adminRemoveCompanyMember(companyId, userId) {
  return request(`/api/company/admin/${encodeURIComponent(companyId)}/members/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
  })
}

// ── Admin: выдача активов/предметов игроку ───────────────────────────────────

/** Каталоги для выдачи: активы (assets) и железо (hardware). */
export async function adminFetchGrantCatalogs() {
  const [assets, hardware] = await Promise.all([
    request('/api/assets/admin/catalog'),
    request('/api/admin/shop/catalog'),
  ])
  return { assets: assets.items, hardware: hardware.items }
}

/** Выдать актив игроку бесплатно (шт.). */
export async function adminGrantAsset(userId, slug, quantity = 1) {
  return request(`/api/assets/admin/grant/${encodeURIComponent(userId)}`, {
    method: 'POST',
    body: JSON.stringify({ slug, quantity }),
  })
}

/** Выдать предмет (железо) игроку бесплатно (шт.). */
export async function adminGrantHardware(userId, itemId, quantity = 1) {
  return request(`/api/admin/shop/grant/${encodeURIComponent(userId)}`, {
    method: 'POST',
    body: JSON.stringify({ item_id: itemId, quantity }),
  })
}

// ── Admin economy panel ────────────────────────────────────────────────────────

export async function fetchEconomyAnalytics() {
  return request('/api/admin/economy/analytics')
}

export async function fetchEconomyConfig() {
  return request('/api/admin/economy/config')
}

export async function updateEconomyConfig(data) {
  return request('/api/admin/economy/config', { method: 'POST', body: JSON.stringify(data) })
}

export async function fetchGameBalance() {
  return request('/api/admin/game-balance')
}

export async function updateGameBalance(patch) {
  return request('/api/admin/game-balance', { method: 'PATCH', body: JSON.stringify({ patch }) })
}

// ── Crypto API ────────────────────────────────────────────────────────────────

export async function openCryptoAccount() {
  return request('/api/crypto/account/open', { method: 'POST' })
}

export async function fetchCryptoAccount() {
  return request('/api/crypto/account')
}

export async function fetchUtilityAccount() {
  return request('/api/account/utility')
}

export async function utilityTopUp(amount, category = 'other') {
  return request('/api/account/utility/topup', {
    method: 'POST',
    body: JSON.stringify({ amount, category }),
  })
}

export async function fetchCreditOverview() {
  return request('/api/bank/credit/overview')
}

export async function takeLoan(amount) {
  return request('/api/bank/credit/take', {
    method: 'POST',
    body: JSON.stringify({ amount }),
  })
}

export async function repayLoan(loanId) {
  return request(`/api/bank/credit/repay/${loanId}`, { method: 'POST' })
}

export async function openDeposit(amount) {
  return request('/api/bank/deposit/open', {
    method: 'POST',
    body: JSON.stringify({ amount }),
  })
}

export async function closeDeposit(depositId) {
  return request(`/api/bank/deposit/close/${depositId}`, { method: 'POST' })
}

export async function fetchP2POffers() {
  return request('/api/bank/p2p/offers')
}

export async function fetchMyP2PLoans() {
  return request('/api/bank/p2p/loans')
}

export async function createP2POffer({ side, amount, termDays, dailyRate }) {
  return request('/api/bank/p2p/offers', {
    method: 'POST',
    body: JSON.stringify({ side, amount, term_days: termDays, daily_rate: dailyRate }),
  })
}

export async function acceptP2POffer(offerId) {
  return request(`/api/bank/p2p/offers/${offerId}/accept`, { method: 'POST' })
}

export async function repayP2PLoan(loanId) {
  return request(`/api/bank/p2p/loans/${loanId}/repay`, { method: 'POST' })
}

export async function donateToBank(amount) {
  return request('/api/bank/p2p/donate', {
    method: 'POST',
    body: JSON.stringify({ amount }),
  })
}

export async function fetchBankAuctions() {
  return request('/api/bank/p2p/auctions')
}

export async function fetchCreditAuctions() {
  return request('/api/bank/credit/auctions')
}

export async function bidCreditAuction(auctionId, amount) {
  return request(`/api/bank/credit/auctions/${auctionId}/bid`, {
    method: 'POST',
    body: JSON.stringify({ amount }),
  })
}

export async function fetchDonations() {
  return request('/api/bank/p2p/donations')
}

export async function bidBankAuction(auctionId, amount) {
  return request(`/api/bank/p2p/auctions/${auctionId}/bid`, {
    method: 'POST',
    body: JSON.stringify({ amount }),
  })
}

export async function fetchCryptoMarket() {
  return request('/api/crypto/market')
}

export async function tradeCrypto(symbol, action, quantity) {
  return request('/api/crypto/trade', {
    method: 'POST',
    body: JSON.stringify({ symbol, action, quantity }),
  })
}

export async function quoteCrypto(symbol, action, quantity) {
  const qs = new URLSearchParams({ symbol, action, quantity: String(quantity) })
  return request(`/api/crypto/quote?${qs}`)
}

export async function transferCrypto(recipient, symbol, amount) {
  return request('/api/crypto/transfer', {
    method: 'POST',
    body: JSON.stringify({ recipient, symbol, amount }),
  })
}

export async function fetchCryptoTransfers(limit = 30) {
  return request(`/api/crypto/transfers?limit=${limit}`)
}

export async function adminUpdateCoin(symbol, data) {
  return request(`/api/crypto/admin/${encodeURIComponent(symbol)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminCreateCoin(data) {
  return request('/api/crypto/admin', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function adminDeleteCoin(symbol) {
  return request(`/api/crypto/admin/${encodeURIComponent(symbol)}`, { method: 'DELETE' })
}

// ── Synthetic transactions (bots) API ────────────────────────────────────────

export async function fetchSyntheticConfig() {
  return request('/api/admin/synthetic/config')
}

export async function saveSyntheticConfig(config) {
  return request('/api/admin/synthetic/config', {
    method: 'POST',
    body: JSON.stringify(config),
  })
}

export async function triggerSynthetic(body = {}) {
  return request('/api/admin/synthetic/trigger', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function fetchSyntheticOrders(limit = 50) {
  return request(`/api/admin/synthetic/orders?limit=${limit}`)
}

// ── Stock Trading API ─────────────────────────────────────────────────────────

export async function fetchStocksV2() {
  return request('/api/v2/stocks')
}

export async function fetchStockV2(symbol) {
  return request(`/api/v2/stocks/${encodeURIComponent(symbol)}`)
}

export async function tradeStock(symbol, action, quantity) {
  return request('/api/v2/stocks/trade', {
    method: 'POST',
    body: JSON.stringify({ symbol, action, quantity }),
  })
}

export async function quoteStock(symbol, action, quantity) {
  const qs = new URLSearchParams({ symbol, action, quantity: String(quantity) })
  return request(`/api/v2/stocks/quote?${qs}`)
}

export async function fetchPortfolio() {
  return request('/api/v2/stocks/portfolio')
}

export async function fetchStockOrders(limit = 50) {
  const params = new URLSearchParams()
  if (limit) params.set('limit', limit)
  return request(`/api/v2/stocks/orders?${params.toString()}`)
}

export async function fetchStockEvents(symbol = null, limit = 20) {
  const params = new URLSearchParams()
  if (symbol) params.set('symbol', symbol)
  if (limit) params.set('limit', limit)
  return request(`/api/v2/stocks/events?${params.toString()}`)
}

export async function updateStockConfig(symbol, configData) {
  return request(`/api/v2/stocks/${encodeURIComponent(symbol)}/config`, {
    method: 'PATCH',
    body: JSON.stringify(configData),
  })
}

export async function payDividend(symbol, perShare) {
  return request(`/api/v2/stocks/${encodeURIComponent(symbol)}/dividend`, {
    method: 'POST',
    body: JSON.stringify({ perShare }),
  })
}

// ── Assets API (real estate / business / cars) ─────────────────────────────────

export async function fetchAssetMarket(opts = {}) {
  const params = new URLSearchParams()
  const { type, search, min_price, max_price } = opts
  if (type) params.set('type', type)
  if (search) params.set('search', search)
  if (min_price != null) params.set('min_price', min_price)
  if (max_price != null) params.set('max_price', max_price)
  const q = params.toString()
  return request(`/api/assets/market${q ? `?${q}` : ''}`)
}

export async function buyAsset(slug) {
  return request('/api/assets/buy', { method: 'POST', body: JSON.stringify({ slug }) })
}

export async function fetchMyAssets(type) {
  const q = type ? `?type=${encodeURIComponent(type)}` : ''
  return request(`/api/assets/mine${q}`)
}

// Активные мировые события (backend/market_events.py) — баннер на «Обзоре»
// и попапы в NotificationCenter.
export async function fetchActiveWorldEvents() {
  return request('/api/events/active')
}

export async function fetchEconomyEvents() {
  return request('/api/admin/economy/events')
}

export async function startEconomyEvent(type) {
  return request('/api/admin/economy/events/start', { method: 'POST', body: JSON.stringify({ type }) })
}

export async function stopEconomyEvent(eventId) {
  return request(`/api/admin/economy/events/${encodeURIComponent(eventId)}/stop`, { method: 'POST' })
}

// ── Центральный рынок: лоты игроков (p2p) ───────────────────────────────────
// kind: "asset" (itemId = _id актива из «Моих активов», qty всегда 1)
//     | "hardware" (itemId = id железа из магазина, qty ≤ кол-ва свободных штук).
// Режим «свободный предмет» не поддерживается сервером: продавать можно только
// то, чем владеешь. Сервер возвращает лот: {id, kind, itemId, name, qty,
// pricePerItem, sellerId, seller, createdAt}.

export async function fetchMarketLots() {
  return request('/api/market/lots')
}

export async function createMarketLot({ kind, itemId, qty = 1, pricePerItem }) {
  return request('/api/market/lots', {
    method: 'POST',
    body: JSON.stringify({ kind, itemId, qty, pricePerItem }),
  })
}

export async function updateMarketLot(lotId, { qty, pricePerItem }) {
  return request(`/api/market/lots/${encodeURIComponent(lotId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ qty, pricePerItem }),
  })
}

export async function cancelMarketLot(lotId) {
  return request(`/api/market/lots/${encodeURIComponent(lotId)}`, { method: 'DELETE' })
}

// Покупка qty штук из лота. Вернёт 409, если лот уже купил кто-то другой.
export async function buyMarketLot(lotId, qty = 1) {
  return request(`/api/market/lots/${encodeURIComponent(lotId)}/buy`, {
    method: 'POST',
    body: JSON.stringify({ qty }),
  })
}

export async function collectAsset(id) {
  return request(`/api/assets/${encodeURIComponent(id)}/collect`, { method: 'POST' })
}

export async function collectAllAssets() {
  return request('/api/assets/collect-all', { method: 'POST' })
}

export async function upgradeAsset(id, levels = 1) {
  return request(`/api/assets/${encodeURIComponent(id)}/upgrade`, {
    method: 'POST', body: JSON.stringify({ levels }),
  })
}

export async function fetchUpgradePreview(id) {
  return request(`/api/assets/${encodeURIComponent(id)}/upgrade-preview`)
}

export async function sellAsset(id) {
  return request(`/api/assets/${encodeURIComponent(id)}/sell`, { method: 'POST' })
}

export async function sellAssetsBulk(slug) {
  return request('/api/assets/sell-bulk', {
    method: 'POST',
    body: JSON.stringify({ slug }),
  })
}

export async function transferAssetToCompany(id) {
  return request(`/api/assets/${encodeURIComponent(id)}/transfer-to-company`, { method: 'POST' })
}

export async function transferAssetToPlayer(id, toUsername) {
  return request(`/api/assets/${encodeURIComponent(id)}/transfer-to-player`, {
    method: 'POST', body: JSON.stringify({ toUsername }),
  })
}

export async function tuneCar(id, part) {
  return request(`/api/assets/${encodeURIComponent(id)}/tune`, { method: 'POST', body: JSON.stringify({ part }) })
}

// Улучшение «Майнинг» для дома: покупается 1 раз, цена = basement * 10 000.
export async function buyMiningUpgrade(id) {
  return request(`/api/assets/${encodeURIComponent(id)}/mining/buy`, { method: 'POST' })
}

export async function listPropertyForRent(id, minHours) {
  return request(`/api/assets/${encodeURIComponent(id)}/rent/list`, {
    method: 'POST', body: JSON.stringify({ minHours }),
  })
}

export async function cancelRent(id) {
  return request(`/api/assets/${encodeURIComponent(id)}/rent/cancel`, { method: 'POST' })
}

// ── Materials for business ───────────────────────────────────────────────────

// Цена материалов зависит от дохода КОНКРЕТНОГО бизнеса (см. assets._materials_unit_price):
// без assetId сервер вернёт цену самого дешёвого бизнеса из каталога.
export async function fetchMaterialsPrice(assetId) {
  const q = assetId ? `?assetId=${encodeURIComponent(assetId)}` : ''
  return request(`/api/assets/materials/price${q}`)
}

export async function buyMaterials(id, qty) {
  return request(`/api/assets/${encodeURIComponent(id)}/materials/buy`, {
    method: 'POST', body: JSON.stringify({ qty }),
  })
}

// ── Notifications API ───────────────────────────────────────────────────────────

export async function fetchNotifications(limit = 30, category = null, excludeCategory = null) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (category) params.set('category', category)
  if (excludeCategory) params.set('exclude_category', excludeCategory)
  return request(`/api/notifications?${params}`)
}

export async function markNotificationRead(id) {
  return request(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' })
}

export async function markAllNotificationsRead() {
  return request('/api/notifications/read-all', { method: 'POST' })
}

// ── Market data (history / asset detail / favorites) ────────────────────────────

export async function fetchMarketAsset(market, symbol) {
  return request(`/api/market/asset?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}`)
}

export async function fetchMarketHistory(market, symbol, interval = '7d') {
  return request(`/api/market/history?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`)
}

export async function adminListPriceHistory(market, symbol, opts = {}) {
  const params = new URLSearchParams({ market, symbol })
  const { q, skip, limit, sort, order } = opts
  if (q) params.set('q', q)
  if (skip != null) params.set('skip', skip)
  if (limit != null) params.set('limit', limit)
  if (sort) params.set('sort', sort)
  if (order != null) params.set('order', order)
  return request(`/api/admin/price-history?${params.toString()}`)
}

export async function adminAddPricePoint(data) {
  return request('/api/admin/price-history', { method: 'POST', body: JSON.stringify(data) })
}

export async function adminUpdatePricePoint(pointId, data) {
  return request(`/api/admin/price-history/${encodeURIComponent(pointId)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function adminDeletePricePoint(pointId) {
  return request(`/api/admin/price-history/${encodeURIComponent(pointId)}`, { method: 'DELETE' })
}

export async function adminRegeneratePriceHistory(data) {
  return request('/api/admin/price-history/regenerate', { method: 'POST', body: JSON.stringify(data) })
}

export async function fetchFavorites() {
  return request('/api/favorites')
}

export async function toggleFavorite(market, symbol) {
  return request('/api/favorites/toggle', { method: 'POST', body: JSON.stringify({ market, symbol }) })
}

// ── Company API ────────────────────────────────────────────────────────────────

export async function fetchCompany() {
  return request('/api/company')
}

export async function createCompany(name) {
  return request('/api/company', { method: 'POST', body: JSON.stringify({ name }) })
}

export async function updateCompanySettings(payload) {
  return request('/api/company', { method: 'PATCH', body: JSON.stringify(payload) })
}

export async function disbandCompany() {
  return request('/api/company', { method: 'DELETE' })
}

export async function leaveCompany() {
  return request('/api/company/leave', { method: 'POST' })
}

export async function updateMemberSalary(memberUserId, settings) {
  const body = typeof settings === 'number' ? { salary: settings } : settings
  return request(`/api/company/members/${encodeURIComponent(memberUserId)}`, {
    method: 'PATCH', body: JSON.stringify(body),
  })
}

export async function updateOwnerSalary(salary) {
  return request('/api/company/owner-salary', {
    method: 'PATCH', body: JSON.stringify({ salary }),
  })
}

export async function fireMember(memberUserId) {
  return request(`/api/company/members/${encodeURIComponent(memberUserId)}`, { method: 'DELETE' })
}

export async function fetchCompanyCandidate(username) {
  return request(`/api/company/candidate/${encodeURIComponent(username)}`)
}

export async function inviteEmployee({ username, role, salary }) {
  return request('/api/company/invite', { method: 'POST', body: JSON.stringify({ username, role, salary }) })
}

export async function fetchMyInvites() {
  return request('/api/company/invites')
}

export async function acceptInvite(inviteId) {
  return request(`/api/company/invites/${encodeURIComponent(inviteId)}/accept`, { method: 'POST' })
}

export async function declineInvite(inviteId) {
  return request(`/api/company/invites/${encodeURIComponent(inviteId)}/decline`, { method: 'POST' })
}

export async function fetchMyJobs() {
  return request('/api/company/my-jobs')
}

export async function fetchCompanies(search) {
  const q = search ? `?search=${encodeURIComponent(search)}` : ''
  return request(`/api/company/list${q}`)
}

export async function applyToCompany(companyId) {
  return request(`/api/company/apply/${encodeURIComponent(companyId)}`, { method: 'POST' })
}

export async function acceptApplication(appId) {
  return request(`/api/company/applications/${encodeURIComponent(appId)}/accept`, { method: 'POST' })
}

export async function declineApplication(appId) {
  return request(`/api/company/applications/${encodeURIComponent(appId)}/decline`, { method: 'POST' })
}

export async function collectCompanyProfit() {
  return request('/api/company/collect', { method: 'POST' })
}

export async function companyDeposit(amount) {
  return request('/api/company/deposit', { method: 'POST', body: JSON.stringify({ amount }) })
}

export async function companyWithdraw(amount) {
  return request('/api/company/withdraw', { method: 'POST', body: JSON.stringify({ amount }) })
}

export async function companyIpo({ symbol, totalShares }) {
  return request('/api/company/ipo', {
    method: 'POST', body: JSON.stringify({ symbol, totalShares }),
  })
}

export async function companyDividend(perShare) {
  return request('/api/company/dividend', {
    method: 'POST', body: JSON.stringify({ perShare }),
  })
}

export async function companyRecallStock() {
  return request('/api/company/stock/recall', { method: 'POST' })
}

export async function companyIssueCrypto({ symbol, supply, name }) {
  return request('/api/company/crypto', {
    method: 'POST', body: JSON.stringify({ symbol, supply, name }),
  })
}

export async function companyRecallCrypto() {
  return request('/api/company/crypto/recall', { method: 'POST' })
}

// ── Обязанности сотрудников (clerk / procurement) ──────────────────────────────

export async function setMemberDuty(memberUserId, duty) {
  return request(`/api/company/members/${encodeURIComponent(memberUserId)}/duty`, {
    method: 'PATCH', body: JSON.stringify({ duty }),
  })
}

export async function fetchCompanyTasks() {
  return request('/api/company/tasks')
}

export async function submitCompanyTask(taskId, values) {
  return request(`/api/company/tasks/${encodeURIComponent(taskId)}/submit`, {
    method: 'POST', body: JSON.stringify({ values }),
  })
}

export async function fetchProcurementInfo() {
  return request('/api/company/procurement')
}

export async function procureResource({ resource, qty, unitId }) {
  return request('/api/company/procurement', {
    method: 'POST', body: JSON.stringify({ resource, qty, unitId }),
  })
}

// ── Media / СМИ (разоблачения) ─────────────────────────────────────────────────

export async function fetchMediaStatus() {
  return request('/api/media/status')
}

export async function fetchMediaTargets() {
  return request('/api/media/targets')
}

export async function fetchMediaFeed() {
  return request('/api/media/feed')
}

export async function orderExpose({ targetType, targetId, budget }) {
  return request('/api/media/expose', {
    method: 'POST', body: JSON.stringify({ targetType, targetId, budget }),
  })
}

// ── City Roof (minigame + WarCoin) ─────────────────────────────────────────────

export async function fetchCityMap({ allRooms = false, roomCode = null } = {}) {
  const params = new URLSearchParams()
  if (allRooms) params.set('allRooms', 'true')
  if (roomCode) params.set('roomCode', roomCode)
  const query = params.toString()
  return request(`/api/cityroof/map${query ? `?${query}` : ''}`)
}

export async function fetchWarcoin() {
  return request('/api/cityroof/warcoin')
}

export async function buyWarcoin(amount) {
  return request('/api/cityroof/warcoin/buy', { method: 'POST', body: JSON.stringify({ amount }) })
}

export async function attackBusiness(id) {
  return request(`/api/cityroof/attack/${encodeURIComponent(id)}`, { method: 'POST' })
}

export async function guessCombination(sessionId, guess) {
  return request('/api/cityroof/guess', { method: 'POST', body: JSON.stringify({ sessionId, guess }) })
}

export async function protectBusiness(id, level) {
  return request(`/api/cityroof/protect/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ level }) })
}

export async function fetchSeasons() {
  return request('/api/cityroof/seasons')
}

export async function adminFetchCityRooms() {
  return request('/api/cityroof/admin/rooms')
}

export async function buyDualShield(businessId, assetId) {
  return request(`/api/cityroof/dualshield/${encodeURIComponent(businessId)}`, {
    method: 'POST',
    body: JSON.stringify({ assetId }),
  })
}

export async function fetchCityBonuses() {
  return request('/api/cityroof/bonuses')
}

export async function fetchMyStudios() {
  return request('/api/cityroof/itstudio/mystudios')
}

export async function buyStudioMaterials(assetId, qty) {
  return request('/api/cityroof/itstudio/materials/buy', { method: 'POST', body: JSON.stringify({ assetId, qty }) })
}

export async function orderStudioJob(assetId, businessId, type) {
  return request('/api/cityroof/itstudio/order', { method: 'POST', body: JSON.stringify({ assetId, businessId, type }) })
}

export async function fetchItStudioJobs() {
  return request('/api/cityroof/itstudio/jobs')
}

// ── Hardware shop ───────────────────────────────────────────────────────────────

export async function fetchShopCatalog(category) {
  const q = category ? `?category=${encodeURIComponent(category)}` : ''
  return request(`/api/shop/catalog${q}`)
}

export async function buyHardware(itemId, quantity = 1) {
  return request('/api/shop/buy', { method: 'POST', body: JSON.stringify({ itemId, quantity }) })
}

/** Продать (списать) купленные компоненты с возвратом части стоимости. */
export async function sellHardware(itemId, quantity = 1) {
  return request('/api/shop/sell', { method: 'POST', body: JSON.stringify({ itemId, quantity }) })
}

export async function fetchInventory() {
  return request('/api/shop/inventory')
}

// ── Mining farms ────────────────────────────────────────────────────────────────

export async function fetchFarms(houseId) {
  const q = houseId ? `?houseId=${encodeURIComponent(houseId)}` : ''
  return request(`/api/mining/farms${q}`)
}
// Список домов игрока с подвалом, у каждого — basement и массив слотов
// (свободные/занятые, farmId/farmName если занят).
export async function fetchMiningHouses() { return request('/api/mining/houses') }
export async function fetchMiningMarket() { return request('/api/mining/market') }
export async function fetchMiningParts() { return request('/api/mining/parts') }
// Полный инвентарь железа игрока (каждая единица + где установлена).
export async function fetchHardwareInventory() { return request('/api/mining/inventory') }
export async function createFarm(name, houseId, slotIndex) {
  return request('/api/mining/farms', {
    method: 'POST',
    body: JSON.stringify({ name, houseId, slotIndex }),
  })
}
export async function addCoolant(id) { return request(`/api/mining/farms/${encodeURIComponent(id)}/coolant`, { method: 'POST' }) }
export async function renameAsset(id, name) { return request(`/api/assets/${encodeURIComponent(id)}/rename`, { method: 'PATCH', body: JSON.stringify({ name }) }) }
export async function hitchTrailer(id, truckId) { return request(`/api/assets/${encodeURIComponent(id)}/hitch`, { method: 'POST', body: JSON.stringify({ truckId }) }) }
export async function unhitchTrailer(id) { return request(`/api/assets/${encodeURIComponent(id)}/unhitch`, { method: 'POST' }) }
export async function deleteFarm(id) { return request(`/api/mining/farms/${encodeURIComponent(id)}`, { method: 'DELETE' }) }
export async function installComponent(id, category, hwId, itemId) { return request(`/api/mining/farms/${encodeURIComponent(id)}/install`, { method: 'POST', body: JSON.stringify({ category, hwId, itemId }) }) }
export async function installComponentsBatch(id, items) { return request(`/api/mining/farms/${encodeURIComponent(id)}/install-batch`, { method: 'POST', body: JSON.stringify({ items }) }) }
export async function bulkFarmAction(action, farmIds, extra = {}) { return request('/api/mining/bulk/action', { method: 'POST', body: JSON.stringify({ action, farmIds, ...extra }) }) }
export async function bulkCreateFarms(body) { return request('/api/mining/bulk/create', { method: 'POST', body: JSON.stringify(body) }) }
export async function setHouseGroup(houseId, group) { return request(`/api/mining/houses/${encodeURIComponent(houseId)}/group`, { method: 'POST', body: JSON.stringify({ group }) }) }
export async function bulkAssemble(farmIds, items) { return request('/api/mining/bulk/assemble', { body: JSON.stringify({ farmIds, items }) , method: 'POST' }) }
export async function uninstallComponent(id, hwId) { return request(`/api/mining/farms/${encodeURIComponent(id)}/uninstall`, { method: 'POST', body: JSON.stringify({ hwId }) }) }
export async function startMining(id) { return request(`/api/mining/farms/${encodeURIComponent(id)}/start`, { method: 'POST' }) }
export async function stopMining(id) { return request(`/api/mining/farms/${encodeURIComponent(id)}/stop`, { method: 'POST' }) }
export async function setFarmCoin(id, symbol) { return request(`/api/mining/farms/${encodeURIComponent(id)}/coin`, { method: 'POST', body: JSON.stringify({ symbol }) }) }
export async function setOverclock(id, value) { return request(`/api/mining/farms/${encodeURIComponent(id)}/overclock`, { method: 'POST', body: JSON.stringify({ value }) }) }
export async function repairFarm(id) { return request(`/api/mining/farms/${encodeURIComponent(id)}/repair`, { method: 'POST' }) }
export async function farmManager(id, action, settings) { return request(`/api/mining/farms/${encodeURIComponent(id)}/manager`, { method: 'POST', body: JSON.stringify({ action, ...(settings ? { settings } : {}) }) }) }

// ── Ферма: поле, культуры, машины, топливо ──────────────────────────────────

export async function fetchFarmCatalog() { return request('/api/farm/catalog') }
export async function fetchMyFarm() { return request('/api/farm/my') }
export async function buyFarmCells(assetId, blocks = 1) {
  return request('/api/farm/cells/buy', { method: 'POST', body: JSON.stringify({ assetId, blocks }) })
}
export async function farmPlant(assetId, cropId, cellIndices = []) {
  return request('/api/farm/plant', { method: 'POST', body: JSON.stringify({ assetId, cropId, cellIndices }) })
}
export async function farmHarvest(assetId, cellIndices = []) {
  return request('/api/farm/harvest', { method: 'POST', body: JSON.stringify({ assetId, cellIndices }) })
}
export async function buyFuel(liters) {
  return request('/api/farm/fuel/buy', { method: 'POST', body: JSON.stringify({ liters }) })
}
export async function sellStorage(assetId, cropId, qty) {
  return request('/api/farm/sell-storage', { method: 'POST', body: JSON.stringify({ assetId, cropId, qty }) })
}
export async function fetchFarmVehicles() { return request('/api/farm/vehicles') }
export async function buyFarmVehicle(vehicleId, quantity = 1) {
  return request('/api/farm/vehicles/buy', { method: 'POST', body: JSON.stringify({ vehicleId, quantity }) })
}

// ── Производство: источники → фуры → склады/пекарня (backend/production.py) ──
export async function fetchProductionOverview() { return request('/api/production/overview') }
export async function setProductionConfig(unitId, { destinationId, inputId } = {}) {
  return request(`/api/production/${unitId}/config`, {
    method: 'POST', body: JSON.stringify({ destinationId, inputId }),
  })
}
export async function setProductionTrucks(unitId, slot, truckIds) {
  return request(`/api/production/${unitId}/trucks`, {
    method: 'POST', body: JSON.stringify({ slot, truckIds }),
  })
}
export async function setProductionWorkers(unitId, workers) {
  return request(`/api/production/${unitId}/workers`, {
    method: 'POST', body: JSON.stringify({ workers }),
  })
}
export async function buyProductionFood(unitId, qty) {
  return request(`/api/production/${unitId}/food`, {
    method: 'POST', body: JSON.stringify({ qty }),
  })
}
export async function sellProductionResource(unitId, resource, qty) {
  return request(`/api/production/${unitId}/sell`, {
    method: 'POST', body: JSON.stringify({ resource, qty }),
  })
}
export async function productionHaulNow(unitId) {
  return request(`/api/production/${unitId}/haul-now`, { method: 'POST' })
}
export async function setComponentPrice(unitId, pct) {
  return request(`/api/production/${unitId}/component-price`, {
    method: 'POST',
    body: JSON.stringify({ pct }),
  })
}
export async function sellComponents(unitId, qty) {
  return request(`/api/production/${unitId}/sell-component`, {
    method: 'POST',
    body: JSON.stringify({ qty }),
  })
}
export async function gpuShopCatalog() {
  return request('/api/production/gpu-shop/catalog')
}
export async function shopBuyComponents(unitId, item, qty = 1) {
  return request(`/api/production/${unitId}/shop-buy`, {
    method: 'POST',
    body: JSON.stringify({ item, qty }),
  })
}

// ── Магазин завода видеокарт (витрина владельца и покупка игроками) ──────────
/** Магазин завода: {ok, unitId, published, componentUnitPrice, items: [{id, components, costPrice, price, profit, priced}]}. */
export async function fetchGpuShop(unitId) {
  return request(`/api/production/${encodeURIComponent(unitId)}/gpu-shop`)
}
/** Установить цену товара; price=null — убрать товар из магазина. */
export async function setGpuShopPrice(unitId, item, price) {
  return request(`/api/production/${encodeURIComponent(unitId)}/gpu-shop/price`, {
    method: 'POST', body: JSON.stringify({ item, price }),
  })
}
/** Открыть (published=true) или закрыть магазин. */
export async function setGpuShopPublished(unitId, published) {
  return request(`/api/production/${encodeURIComponent(unitId)}/gpu-shop/publish`, {
    method: 'POST', body: JSON.stringify({ published }),
  })
}
/** Опубликованные магазины всех игроков: {ok, shops: [{unitId, ownerId, ownerName, isOwn, items}]}. */
export async function fetchPublishedGpuShops() {
  return request('/api/production/gpu-shops/published')
}
/** Купить qty штук товара в магазине завода. */
export async function buyGpuShopItem(unitId, item, qty = 1) {
  return request(`/api/production/${encodeURIComponent(unitId)}/gpu-shop/buy`, {
    method: 'POST', body: JSON.stringify({ item, qty }),
  })
}

export {
  API_BASE_URL,
  ApiError,
  request,
  forceLogout,
  logoutUser,
  saveTokens,
  getRefreshToken,
  getTokenExpiryMs,
  refreshAndReschedule,
  startTokenRefresh,
  stopTokenRefresh,
}

// ── Миры (доп-миры с ускоренным временем, см. backend/worlds.py) ────────────

/** Открытые миры для экрана входа (без авторизации). */
export async function fetchWorlds() {
  return request('/api/worlds/active')
}

/** Вход в мир существующим аккаунтом: возвращает мировой token/refresh_token. */
export async function enterWorld(number, { username, password }) {
  return request(`/api/worlds/${number}/enter`, {
    method: 'POST', body: JSON.stringify({ username, password }),
  })
}

/** Регистрация сразу в мир (создаёт и основной аккаунт). */
export async function registerIntoWorld(number, { username, password }) {
  return request(`/api/worlds/${number}/register`, {
    method: 'POST', body: JSON.stringify({ username, password }),
  })
}

/** Вывод суммы из мира в основной аккаунт по курсу 1:scale. */
export async function withdrawFromWorld(number, amount) {
  return request(`/api/worlds/${number}/withdraw`, {
    method: 'POST', body: JSON.stringify({ amount }),
  })
}

/** Лимит вывода из мира (заработанное минус стартовый капитал). */
export async function fetchWorldWithdrawable(number) {
  return request(`/api/worlds/${number}/withdrawable`)
}

/** Админка: список всех миров. */
export async function adminListWorlds() {
  return request('/api/admin/worlds')
}

export async function adminCreateWorld(body) {
  return request('/api/admin/worlds', { method: 'POST', body: JSON.stringify(body) })
}

export async function adminUpdateWorld(number, body) {
  return request(`/api/admin/worlds/${number}`, { method: 'PATCH', body: JSON.stringify(body) })
}

export async function adminDeleteWorld(number) {
  return request(`/api/admin/worlds/${number}`, { method: 'DELETE' })
}

/** Заявка на доступ к приватному миру. */
export async function requestWorldAccess(number, { username, password }) {
  return request(`/api/worlds/${number}/request-access`, {
    method: 'POST', body: JSON.stringify({ username, password }),
  })
}

/** Админка: pending-заявки доступа в мир. */
export async function adminListWorldAccess(number) {
  return request(`/api/admin/worlds/${number}/access-requests`)
}

export async function adminApproveWorldAccess(number, username) {
  return request(`/api/admin/worlds/${number}/access-requests/${encodeURIComponent(username)}/approve`, { method: 'POST' })
}

export async function adminDenyWorldAccess(number, username) {
  return request(`/api/admin/worlds/${number}/access-requests/${encodeURIComponent(username)}/deny`, { method: 'POST' })
}
