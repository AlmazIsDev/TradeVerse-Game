import { useState, useEffect, useCallback, lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import Sidebar from './Sidebar'
import Header from './Header'
import AccountTab from './AccountTab'
import NotificationCenter from './NotificationCenter'
import LegalFooter from './LegalFooter'
import ToastHost from './Toast'
import { fetchCurrentUser, API_BASE_URL, getTokenExpiryMs, refreshAndReschedule } from '../services/api'
import { Shield } from 'lucide-react'

// Остальные вкладки — ленивые: код каждой (~30-110 KB исходника) попадает в
// отдельный чанк и грузится при первом открытии вкладки, а не в стартовый бандл.
const StocksTab = lazy(() => import('./StocksTab'))
const BankTab = lazy(() => import('./BankTab'))
const LoansTab = lazy(() => import('./LoansTab'))
const CryptoTab = lazy(() => import('./CryptoTab'))
const ShopTab = lazy(() => import('./ShopTab'))
const LeaderboardTab = lazy(() => import('./LeaderboardTab'))
const AchievementsTab = lazy(() => import('./AchievementsTab'))
const TutorialTab = lazy(() => import('./TutorialTab'))
const TourOverlay = lazy(() => import('./TourOverlay'))
const MarketTab = lazy(() => import('./MarketTab'))
const CentralMarketTab = lazy(() => import('./CentralMarketTab'))
const MyAssetsTab = lazy(() => import('./MyAssetsTab'))
const InventoryTab = lazy(() => import('./InventoryTab'))
const MyCompanyTab = lazy(() => import('./MyCompanyTab'))
const CityRoofTab = lazy(() => import('./CityRoofTab'))
const MiningTab = lazy(() => import('./MiningTab'))
const CarsTab = lazy(() => import('./CarsTab'))
const PlayerBusinessesTab = lazy(() => import('./PlayerBusinessesTab'))
const SettingsPage = lazy(() => import('./SettingsPage'))
const ClickerTab = lazy(() => import('./ClickerTab'))
const SupportPage = lazy(() => import('./SupportPage'))
const PrivacyTab = lazy(() => import('./PrivacyTab'))
const AdminPanel = lazy(() => import('./AdminPanel'))

function TabFallback() {
  return (
    <div className="loading-state">
      <div className="spinner" />
      <p>…</p>
    </div>
  )
}

const STORAGE_KEY = 'tradeverse_user'
const TOUR_DONE_KEY = 'tradeverse.tour.done'

// Типы WS-сообщений, которые рассылаются ВСЕМ игрокам (не привязаны к текущему
// пользователю). Их не нужно превращать в fetchCurrentUser — иначе каждая
// сделка/тик любого игрока вызывала бы рефетч у всех. Вкладки, которым эти
// данные нужны, слушают tv:realtime и обновляются точечно.
const GLOBAL_BROADCAST_TYPES = new Set([
  'market_update', 'price_tick', 'leaderboard_update', 'economy_stats',
])

function Dashboard({ user, onLogout, onUserUpdate }) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState('account')
  const [showAdmin, setShowAdmin] = useState(false)
  // Обязательный тур для новичков: показываем при первом входе, пока не пройдён
  // или не закрыт вручную (флаг в localStorage — один на браузер, не на аккаунт).
  const [tourOpen, setTourOpen] = useState(() => {
    try { return localStorage.getItem(TOUR_DONE_KEY) ? null : 'main' } catch { return null }
  })

  const closeTour = useCallback(() => {
    try { localStorage.setItem(TOUR_DONE_KEY, '1') } catch { /* ignore */ }
    setTourOpen(null)
  }, [])
  const [balance, setBalance] = useState(user?.balance ?? 0)
  const [tokens, setTokens] = useState(user?.tokens ?? 0)

  const isAdmin = user?.role === 'admin'

  // Realtime: баланс/уведомления через WS, polling в Header — резерв.
  // Access-токен ротируется каждые ~30 мин (backend/auth.py), сервер валидирует
  // его только при хендшейке (backend/ws.py) — поэтому каждый реконнект обязан
  // брать СВЕЖИЙ токен из localStorage, а не снятый при монтировании.
  useEffect(() => {
    let socket
    let ping
    let debounce
    let reconnectTimer
    let cancelled = false
    let reconnectAttempts = 0
    // Всплески событий (напр. серия тиков майнинга) схлопываем в один запрос
    // за баланс/обновление — иначе fetchCurrentUser бил бы на каждое сообщение.
    const scheduleSync = () => {
      if (debounce) return
      debounce = setTimeout(() => {
        debounce = null
        fetchCurrentUser().then(d => {
          if (d?.balance != null) setBalance(d.balance)
          if (d?.tokens != null) setTokens(d.tokens)
        }).catch(() => {})
      }, 1200)
    }
    const connect = async () => {
      if (cancelled) return
      try {
        let stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
        let token = stored.token
        if (!token) return
        // Истёкший токен сервер отклонит сокет (403) — обновляем перед
        // подключением, если истёк/истекает.
        if ((getTokenExpiryMs(token) ?? Infinity) <= Date.now() + 1000) {
          if (!stored.refresh_token) return   // сессия мертва — forceLogout уже сработал
          await refreshAndReschedule()
          stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
          token = stored.token
          if (!token || (getTokenExpiryMs(token) ?? Infinity) <= Date.now()) return
        }
        const url = API_BASE_URL.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(token)
        socket = new WebSocket(url)
        socket.onopen = () => { reconnectAttempts = 0 }
        socket.onmessage = (ev) => {
          let data = null
          try { data = JSON.parse(ev.data) } catch { /* ignore */ }
          // Событие баланса применяем мгновенно (без сетевого запроса) — верхняя
          // панель обновляется сразу при любом изменении баланса.
          if (data?.type === 'balance' && data.balance != null) {
            handleBalanceChange(data.balance)
          } else if (data?.type === 'clicker_balance') {
            // ClickerTab consumes the snapshot directly; it is not a profile sync trigger.
          } else if (data && !GLOBAL_BROADCAST_TYPES.has(data.type)) {
            // Бродкасты не меняют баланс этого игрока — вкладки обновляются сами
            // через tv:realtime (см. GLOBAL_BROADCAST_TYPES выше).
            scheduleSync()
          }
          // Ретрансляция события другим вкладкам (напр. MiningTab слушает 'tv:realtime').
          if (data) { try { window.dispatchEvent(new CustomEvent('tv:realtime', { detail: data })) } catch { /* ignore */ } }
        }
        ping = setInterval(() => {
          try { if (socket.readyState === 1) socket.send('ping') } catch { /* ignore */ }
        }, 25000)
        socket.onclose = () => {
          clearInterval(ping)
          if (cancelled) return
          // Экспоненциальный backoff (макс. 30с) — не долбим сервер при
          // недоступности/отклонении сокета.
          reconnectTimer = setTimeout(connect, Math.min(30000, 1000 * 2 ** reconnectAttempts++))
        }
      } catch { /* ignore — останется polling */ }
    }
    connect()
    return () => {
      cancelled = true
      try {
        clearInterval(ping)
        clearTimeout(debounce)
        clearTimeout(reconnectTimer)
        if (socket) { socket.onclose = null; socket.close() }
      } catch { /* ignore */ }
    }
  }, [])

  // Синхронизируем баланс/профиль с сервером при монтировании (localStorage
  // может устареть — напр. никнейм/аватар были изменены в другой вкладке/сессии).
  useEffect(() => {
    let cancelled = false
    fetchCurrentUser()
      .then(data => {
        if (cancelled || !data) return
        if (data.balance != null) setBalance(data.balance)
        if (data.tokens != null) setTokens(data.tokens)
        onUserUpdate?.({
          balance: data.balance, tokens: data.tokens, username: data.username,
          avatar: data.avatar, banner: data.banner, badges: data.badges,
          created_at: data.created_at,
          role: data.role, adminLevel: data.adminLevel,
          adminFunctions: data.adminFunctions,
        })
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const handleBalanceChange = useCallback((newBalance) => {
    setBalance(newBalance)
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...stored, balance: newBalance }))
    } catch { /* ignore */ }
  }, [])

  const renderContent = () => {
    switch (activeTab) {
      case 'account':
        return <AccountTab balance={balance} />
      case 'stocks':
        return <StocksTab balance={balance} onBalanceChange={handleBalanceChange} currentUserId={user?.id} />
      case 'bank':
        return <BankTab balance={balance} onBalanceChange={handleBalanceChange} onTabChange={setActiveTab} />
      case 'loans':
        return <LoansTab />
      case 'shop':
        return <ShopTab balance={balance} onBalanceChange={handleBalanceChange} />
      case 'cityroof':
        return <CityRoofTab balance={balance} onBalanceChange={handleBalanceChange} currentUserId={user?.id} />
      case 'mining':
        return <MiningTab balance={balance} onBalanceChange={handleBalanceChange} />
      case 'crypto':
        return <CryptoTab balance={balance} onBalanceChange={handleBalanceChange} currentUserId={user?.id} />
      case 'realestate':
        return <MarketTab balance={balance} onBalanceChange={handleBalanceChange} />
      case 'centralmarket':
        return <CentralMarketTab />
      case 'myhomes':
        return <MyAssetsTab defaultType="all" balance={balance} onBalanceChange={handleBalanceChange} onTokensChange={(amount) => setTokens(v => v + amount)} />
      case 'inventory':
        return <InventoryTab balance={balance} onBalanceChange={handleBalanceChange} onTokensChange={(amount) => setTokens(v => v + amount)} onTabChange={setActiveTab} />
      case 'mycompany':
        return <MyCompanyTab balance={balance} onBalanceChange={handleBalanceChange} />
      case 'cars':
        return <CarsTab balance={balance} onBalanceChange={handleBalanceChange} />
      case 'playerbusinesses':
        return <PlayerBusinessesTab />
      case 'clicker':
        return <ClickerTab balance={balance} onBalanceChange={handleBalanceChange} />
      case 'leaderboard':
        return <LeaderboardTab currentUserId={user?.id} />
      case 'achievements':
        return <AchievementsTab />
      case 'tutorial':
        return <TutorialTab onStartTour={(key) => setTourOpen(key ?? 'main')} />
      case 'settings':
        return <SettingsPage user={user} onUserUpdate={onUserUpdate} />
      case 'support':
        return <SupportPage />
      case 'privacy':
        return <PrivacyTab />
      default:
        return <AccountTab balance={balance} />
    }
  }

  return (
    <div className="dashboard">
      <Sidebar activeTab={activeTab} onTabChange={setActiveTab} user={user} />
      <div className="dashboard-main">
        <Header
          user={user}
          balance={balance}
          tokens={tokens}
          onLogout={onLogout}
          onOpenSettings={() => setActiveTab('settings')}
        />
        <div className="dashboard-content">
          <Suspense fallback={<TabFallback />}>
            {renderContent()}
          </Suspense>
        </div>
        <LegalFooter onOpenPrivacy={() => setActiveTab('privacy')} />
      </div>
      <NotificationCenter />
      <ToastHost />
      {isAdmin && (
        <button
          className="admin-fab"
          title={t('dashboard.adminPanel')}
          onClick={() => setShowAdmin(true)}
        >
          <Shield size={22} />
        </button>
      )}
      {tourOpen && (
        <Suspense fallback={null}>
          <TourOverlay startKey={tourOpen} onTabChange={setActiveTab} onClose={closeTour} />
        </Suspense>
      )}
      {showAdmin && (
        <Suspense fallback={null}>
          <AdminPanel user={user} onClose={() => setShowAdmin(false)} />
        </Suspense>
      )}
    </div>
  )
}

export default Dashboard