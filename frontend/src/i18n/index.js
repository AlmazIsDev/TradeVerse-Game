import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';

// Поддерживаются русский, английский, испанский и японский языки. Выбор языка сохраняется
// в localStorage (см. SettingsPage) и должен переживать перезагрузку страницы.
// Локали грузятся лениво: в стартовый бандл вшита только en (fallbackLng),
// остальные (~180 KB JSON каждая) подтягиваются отдельным чанком при смене языка.
const SUPPORTED_LANGUAGES = ['ru', 'en', 'es', 'ja'];
// Язык по navigator.languages (порядок предпочтений): первый ru* -> 'ru',
// первый en* -> 'en', первый es* -> 'es', первый ja* -> 'ja'; если ничего не подошло — 'en'. Без navigator — 'ru' (прежний дефолт).
function detectBrowserLanguage() {
  if (typeof navigator === 'undefined') return 'ru';
  const list = (navigator.languages && navigator.languages.length)
    ? navigator.languages
    : [navigator.language || ''];
  for (const l of list) {
    const code = String(l || '').toLowerCase();
    if (code.startsWith('ru')) return 'ru';
    if (code.startsWith('en')) return 'en';
    if (code.startsWith('es')) return 'es';
    if (code.startsWith('ja')) return 'ja';
  }
  return 'en';
}

const storedLanguage = typeof window !== 'undefined' ? window.localStorage.getItem('language') : null;
const initialLanguage = SUPPORTED_LANGUAGES.includes(storedLanguage) ? storedLanguage : detectBrowserLanguage();

const LAZY_LOCALES = {
  ru: () => import('./locales/ru.json'),
  es: () => import('./locales/es.json'),
  ja: () => import('./locales/ja.json'),
};

// Начинаем загрузку нужной локали до init, чтобы первый рендер не мигал fallback-ом.
// До завершения import i18n ещё не проинициализирован — это ок: react-i18next
// рисует после готовности (ready), а язык хардкодим в init ниже.
const pendingLocale = initialLanguage !== 'en' ? LAZY_LOCALES[initialLanguage]?.() : null;

i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
  },
  lng: initialLanguage,
  fallbackLng: 'en',
  partialBundledLanguages: true,
  interpolation: { escapeValue: false },
});

if (pendingLocale) {
  pendingLocale.then(m => {
    i18n.addResourceBundle(initialLanguage, 'translation', m.default, true, true);
    // addResourceBundle не триггерит re-render: без события первый рендер
    // остаётся на английском fallback-е, хотя lng уже нужный.
    i18n.emit('languageChanged', initialLanguage);
  });
}

// <html lang> в index.html статически равен "ru". Держим атрибут в актуальном
// состоянии: от него зависят переносы слов, подстановка шрифтов и скринридеры.
// Событие languageChanged срабатывает и на старте, и на смене языка в настройках.
if (typeof document !== 'undefined') {
  i18n.on('languageChanged', (lng) => {
    document.documentElement.setAttribute('lang', lng);
    // Ленивая догрузка выбранной локали: en уже вшит, остальные — import().
    if (lng !== 'en' && !i18n.hasResourceBundle(lng, 'translation')) {
      LAZY_LOCALES[lng]?.().then(m => {
        i18n.addResourceBundle(lng, 'translation', m.default, true, true);
      });
    }
  });
}

export default i18n;
