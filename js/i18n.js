// Sistema de Internacionalização
export const DEFAULT_LANG = 'pt-BR';

const STORAGE_KEY = 'preferred_language';
const SUPPORTED_LANGS = new Set(['pt-BR', 'en']);

const I18N = {
  currentLang: DEFAULT_LANG,
  translations: {},
  elementsToTranslate: [],

  async init() {
    await this.loadTranslations(DEFAULT_LANG);
    this.detectElements();
    this.updatePage();
    if (typeof document !== 'undefined') {
      document.documentElement.lang = this.currentLang;
    }
    this.setupLanguageSelector();
    this.restoreLanguagePreference();
  },

  async loadTranslations(lang) {
    try {
      const response = await fetch(`translations/${lang}.json`);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading translations/${lang}.json`);
      }
      this.translations[lang] = await response.json();
      this.currentLang = lang;
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, lang);
      }
    } catch (error) {
      console.error(`Error loading ${lang} translations:`, error);
    }
    return this.translations[lang] || {};
  },

  detectElements() {
    if (typeof document === 'undefined') {
      this.elementsToTranslate = [];
      return;
    }
    // Encontrar elementos com atributos data-i18n-*
    this.elementsToTranslate = Array.from(document.querySelectorAll(
      '[data-i18n-key], [data-i18n-html], [data-i18n-title], [data-i18n-placeholder], [data-i18n-aria-label]'
    ));
  },

  updatePage(customDict = null) {
    if (typeof document === 'undefined') return;
    const dict = customDict || this.translations[this.currentLang] || {};

    // Re-detectar sempre que atualizamos a página: elementos podem ter sido
    // adicionados (ex: QR Code SVG) após a primeira detecção.
    this.detectElements();

    this.elementsToTranslate.forEach((element) => {
      // Atualizar texto puro (textContent — seguro contra XSS)
      if (element.dataset.i18nKey) {
        const key = element.dataset.i18nKey;
        if (dict[key]) {
          element.textContent = dict[key];
        }
      }
      // Atualizar HTML interno (para strings com <strong>, <sub>, <code>, <span>
      // ou spans [data-metric] inline que o loop render() repopula logo em seguida).
      // Os valores vêm de JSONs locais do próprio projeto (mesma origem), não de
      // input do usuário, então innerHTML é controlado pelo autor do site.
      if (element.dataset.i18nHtml) {
        const key = element.dataset.i18nHtml;
        if (dict[key]) {
          element.innerHTML = dict[key];
        }
      }
      // Atualizar título
      if (element.dataset.i18nTitle) {
        const key = element.dataset.i18nTitle;
        if (dict[key]) {
          element.title = dict[key];
        }
      }
      // Atualizar placeholder
      if (element.dataset.i18nPlaceholder) {
        const key = element.dataset.i18nPlaceholder;
        if (dict[key]) {
          element.placeholder = dict[key];
        }
      }
      // Atualizar aria-label
      if (element.dataset.i18nAriaLabel) {
        const key = element.dataset.i18nAriaLabel;
        if (dict[key]) {
          element.setAttribute('aria-label', dict[key]);
        }
      }
    });

    // Atualizar título da página
    if (dict.site_title) {
      document.title = dict.site_title;
    }

    // Atualizar meta description dinamicamente
    if (dict.site_description) {
      const metaDesc = document.querySelector('meta[name="description"]');
      if (metaDesc) {
        metaDesc.setAttribute('content', dict.site_description);
      }
    }
  },

  setupLanguageSelector() {
    if (typeof document === 'undefined') return;
    const buttons = document.querySelectorAll('.lang-btn');
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const lang = btn.dataset.lang;
        if (lang) {
          this.switchLanguage(lang);
        }
      });
    });
  },

  setLoading(isLoading) {
    if (typeof document === 'undefined') return;
    const selector = document.querySelector('.language-selector');
    if (selector) {
      selector.classList.toggle('is-loading', isLoading);
      if (isLoading) {
        selector.setAttribute('aria-busy', 'true');
      } else {
        selector.removeAttribute('aria-busy');
      }
    }
    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.disabled = Boolean(isLoading);
    });
  },

  async switchLanguage(lang) {
    if (!SUPPORTED_LANGS.has(lang) || lang === this.currentLang) return;

    this.setLoading(true);
    try {
      // Atualizar botões ativos e atributo lang do HTML
      if (typeof document !== 'undefined') {
        document.querySelectorAll('.lang-btn').forEach((btn) => {
          const isSelected = btn.dataset.lang === lang;
          btn.classList.toggle('active', isSelected);
          btn.classList.toggle('is-active', isSelected);
          btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
        });
        document.documentElement.lang = lang;
      }

      // Carregar nova tradução se necessário
      if (!this.translations[lang]) {
        await this.loadTranslations(lang);
      } else {
        this.currentLang = lang;
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_KEY, lang);
        }
      }

      this.updatePage();
    } finally {
      this.setLoading(false);
    }
  },

  restoreLanguagePreference() {
    if (typeof localStorage === 'undefined' || typeof document === 'undefined') return;
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && SUPPORTED_LANGS.has(saved)) {
      const button = document.querySelector(`.lang-btn[data-lang="${saved}"]`);
      if (button) {
        button.click();
      }
    }
  },
};

// Compatibilidade com os helpers nomeados usados em js/main.js
export function getCurrentLang() {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && SUPPORTED_LANGS.has(saved)) {
      return saved;
    }
  }
  return I18N.currentLang || DEFAULT_LANG;
}

export function setCurrentLang(lang) {
  const normalized = SUPPORTED_LANGS.has(lang) ? lang : DEFAULT_LANG;
  I18N.currentLang = normalized;
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, normalized);
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = normalized;
  }
  return normalized;
}

export async function loadDict(lang) {
  const normalized = SUPPORTED_LANGS.has(lang) ? lang : DEFAULT_LANG;
  if (I18N.translations[normalized]) {
    return I18N.translations[normalized];
  }
  return I18N.loadTranslations(normalized);
}

export function applyStaticTranslations(dict) {
  I18N.updatePage(dict);
}

export function t(dict, key, vars = null) {
  const template = dict && Object.hasOwn(dict, key) ? dict[key] : key;
  if (!vars || typeof template !== 'string') return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, name) => (
    Object.hasOwn(vars, name) ? String(vars[name]) : `{${name}}`
  ));
}

export function setLanguageLoading(isLoading) {
  I18N.setLoading(isLoading);
}

export default I18N;
