import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { request, enterWorld, registerIntoWorld, requestWorldAccess } from '../services/api'

// Разбор ника с мировым суффиксом: "Вася&1" → { base: "Вася", world: 1 }.
// Суффикс — способ входа в доп-мир; в основных аккаунтах "&" в нике не ждём.
function parseWorldSuffix(username) {
  const m = String(username || '').trim().match(/^(.*)&(\d+)$/)
  return m ? { base: m[1], world: parseInt(m[2], 10) } : null
}

// Должно совпадать с USERNAME_RE в backend/schemas.py — сервер всё равно отклонит.
const USERNAME_RE = /^[A-Za-z0-9_-]{3,32}$/

function AuthPage({ onLogin }) {
  const { t } = useTranslation()
  const [tab, setTab] = useState('login')
  const [pendingWorld, setPendingWorld] = useState(null) // { base, world } — экран приватного мира
  const [worldMsg, setWorldMsg] = useState('')
  const [formData, setFormData] = useState({
    username: '',
    password: '',
    confirmPassword: '',
    referrerUsername: ''
  })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const requestAccess = async () => {
    const suffix = parseWorldSuffix(formData.username)
    if (!suffix || !formData.password) {
      setError(t('auth.fillAllFields'))
      return
    }
    setLoading(true)
    try {
      await requestWorldAccess(suffix.world, { username: suffix.base, password: formData.password })
      setWorldMsg(t('auth.worldAccessRequested', 'Заявка отправлена — жди одобрения админа'))
    } catch (err) {
      setWorldMsg(err.message || t('auth.loginError'))
    }
    setLoading(false)
  }

  const handleChange = (e) => {
    const { name, value } = e.target
    setFormData(prev => ({ ...prev, [name]: value }))
    setError('')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')

    if (!formData.username || !formData.password) {
      setError(t('auth.fillAllFields'))
      return
    }

    if (tab === 'register') {
      // Проверяем без суффикса мира: "Вася&1" валидируется по базе "Вася".
      const baseName = parseWorldSuffix(formData.username)?.base ?? formData.username
      if (!USERNAME_RE.test(baseName)) {
        setError(t('auth.usernameInvalid'))
        return
      }
      if (!formData.confirmPassword) {
        setError(t('auth.confirmYourPassword'))
        return
      }
      if (formData.password !== formData.confirmPassword) {
        setError(t('auth.passwordsMismatch'))
        return
      }
    }

    if (formData.password.length < 6) {
      setError(t('auth.passwordTooShort'))
      return
    }

    setLoading(true)

    try {
      const suffix = parseWorldSuffix(formData.username)
      if (suffix) {
        // Вход в мир: "Ник&НомерМира", пароль тот же, что у основного аккаунта.
        let wdata
        try {
          wdata = await (tab === 'login' ? enterWorld : registerIntoWorld)(suffix.world, {
            username: suffix.base, password: formData.password,
          })
        } catch (werr) {
          // Приватный мир: экран «запросить доступ».
          if (werr?.status === 403) {
            setPendingWorld(suffix)
            setWorldMsg(werr.message || '')
            return
          }
          throw werr
        }
        onLogin({
          id: wdata.id,
          username: wdata.username,
          role: wdata.role || 'user',
          card_number: wdata.card_number || null,
          card_visible: wdata.card_visible !== undefined ? wdata.card_visible : true,
          token: wdata.token,
          refresh_token: wdata.refresh_token || null,
          world: wdata.world,
          world_name: wdata.world_name,
          world_scale: wdata.scale,
          balance: wdata.balance,
        })
        return
      }

      const endpoint = tab === 'login' ? '/api/login' : '/api/register'
      const body = tab === 'login'
        ? { username: formData.username, password: formData.password }
        : {
            username: formData.username,
            password: formData.password,
            confirm_password: formData.confirmPassword,
            referrer_username: formData.referrerUsername.trim() || null,
          }

      const data = await request(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      })

      // Передаём полный объект пользователя (id, username, role, card_number, card_visible, token, refresh_token)
      onLogin({
        id: data.id,
        username: data.username || formData.username,
        role: data.role || 'user',
        card_number: data.card_number || null,
        card_visible: data.card_visible !== undefined ? data.card_visible : true,
        token: data.token || null,
        refresh_token: data.refresh_token || null,
      })
    } catch (err) {
      // Показываем ошибку сервера пользователю
      setError(err.message || t('auth.loginError'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="auth-container">
      <div className="auth-left">
        <div className="brand-logo"><img src="/favicon.svg" alt="TradeVerse" className="logo-glyph" /></div>
        <h2>TradeVerse</h2>
        <p className="brand-tagline">{t('auth.tagline')}</p>

        <div className="features">
          <div className="feature">
            <div className="feature-icon">📈</div>
            <div>
              <h3>{t('auth.featureStocksTitle')}</h3>
              <p>{t('auth.featureStocksDesc')}</p>
            </div>
          </div>
          <div className="feature">
            <div className="feature-icon">🪙</div>
            <div>
              <h3>{t('auth.featureCryptoTitle')}</h3>
              <p>{t('auth.featureCryptoDesc')}</p>
            </div>
          </div>
          <div className="feature">
            <div className="feature-icon">⚔️</div>
            <div>
              <h3>{t('auth.featureWarTitle')}</h3>
              <p>{t('auth.featureWarDesc')}</p>
            </div>
          </div>
          <div className="feature">
            <div className="feature-icon">🏛️</div>
            <div>
              <h3>{t('auth.featureEmpireTitle')}</h3>
              <p>{t('auth.featureEmpireDesc')}</p>
            </div>
          </div>
        </div>

        <p className="brand-footer">{t('auth.footerText')}</p>
      </div>

      <div className="auth-right">
        <div className="auth-card">
          <div className="tab-switcher">
            <button
              className={`tab-btn ${tab === 'login' ? 'active' : ''}`}
              onClick={() => { setTab('login'); setError(''); }}
            >
              {t('auth.login')}
            </button>
            <button
              className={`tab-btn ${tab === 'register' ? 'active' : ''}`}
              onClick={() => { setTab('register'); setError(''); }}
            >
              {t('auth.register')}
            </button>
          </div>

          <div className="auth-header">
            <h1>{tab === 'login' ? t('auth.loginTitle') : t('auth.registerTitle')}</h1>
            <p>{tab === 'login' ? t('auth.loginSubtitle') : t('auth.registerSubtitle')}</p>
          </div>

          {error && <div className="error-message">{error}</div>}

          {pendingWorld && (
            <div className="world-private-screen">
              <div className="world-private-icon">🔒</div>
              <h2>{t('auth.worldPrivateTitle', 'Мир #{{n}} приватный', { n: pendingWorld.world })}</h2>
              {worldMsg && <p className="world-private-msg">{worldMsg}</p>}
              <p className="world-private-hint">{t('auth.worldPrivateHint', 'Чтобы попасть в этот мир, отправь заявку — админ одобрит её вручную.')}</p>
              <button type="button" className="submit-btn" onClick={requestAccess} disabled={loading}>
                {loading ? t('common.loading') : t('auth.worldRequestAccess', 'Запросить доступ')}
              </button>
              <button type="button" className="world-back-btn" onClick={() => { setPendingWorld(null); setWorldMsg('') }}>
                {t('common.back', 'Назад')}
              </button>
            </div>
          )}

          {!pendingWorld && (
          <form onSubmit={handleSubmit} className="auth-form">
            <div className="form-group">
              <label htmlFor="username">{t('auth.username')}</label>
              <input
                type="text"
                id="username"
                name="username"
                placeholder={t('auth.enterUsername')}
                value={formData.username}
                onChange={handleChange}
              />
              {tab === 'register' && (
                <span className="auth-field-hint">{t('auth.usernameHint')}</span>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="password">{t('auth.password')}</label>
              <input
                type="password"
                id="password"
                name="password"
                placeholder={t('auth.enterPassword')}
                value={formData.password}
                onChange={handleChange}
              />
            </div>

            {tab === 'register' && (
              <div className="form-group">
                <label htmlFor="confirmPassword">{t('auth.confirmPassword')}</label>
                <input
                  type="password"
                  id="confirmPassword"
                  name="confirmPassword"
                  placeholder={t('auth.repeatPassword')}
                  value={formData.confirmPassword}
                  onChange={handleChange}
                />
              </div>
            )}

            {tab === 'register' && (
              <div className="form-group">
                <label htmlFor="referrerUsername">{t('auth.referrerLabel', 'Никнейм друга (необязательно)')}</label>
                <input
                  type="text"
                  id="referrerUsername"
                  name="referrerUsername"
                  placeholder={t('auth.referrerPlaceholder', 'Ник пригласившего друга')}
                  value={formData.referrerUsername}
                  onChange={handleChange}
                />
              </div>
            )}

            <button type="submit" className="submit-btn" disabled={loading}>
              {loading
                ? t('common.loading')
                : tab === 'login'
                  ? t('auth.loginButton')
                  : t('auth.registerButton')}
            </button>
          </form>
          )}
        </div>
      </div>
    </div>
  )
}

export default AuthPage
