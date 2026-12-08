import { useTranslation } from 'react-i18next'
import { ShieldCheck } from 'lucide-react'
import '../privacy.css'

// Политика конфиденциальности как вкладка: текст — в локалях под `privacy.*`,
// переводится вместе с интерфейсом.
function PrivacyTab() {
  const { t } = useTranslation()
  const list = (key) => {
    const v = t(key, { returnObjects: true })
    return Array.isArray(v) ? v : []
  }

  return (
    <div className="privacy-tab">
      <div className="leaderboard-title-row">
        <ShieldCheck size={22} className="icon" />
        <h2 className="tab-title">{t('legal.privacy')}</h2>
      </div>
      <p className="privacy-updated">{t('privacy.updated')}</p>

      {list('privacy.sections').map((section, i) => (
        <section key={i} className="privacy-section">
          <h3>{section.title}</h3>
          {(section.paragraphs || []).map((p, j) => <p key={j}>{p}</p>)}
          {(section.items || []).length > 0 && (
            <ul>{section.items.map((item, j) => <li key={j}>{item}</li>)}</ul>
          )}
        </section>
      ))}
    </div>
  )
}

export default PrivacyTab
