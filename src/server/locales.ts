// OpenCI가 지원하는 언어. 이 순서가 언어 선택 목록의 순서이고 첫 항목이 기본 언어다.
// home 은 언어별 주소의 앞부분이다. 문구는 site/text/<code>.json 에 있다.
export const LOCALES = [
  { code: "en", tag: "en", og: "en_US", name: "English", home: "/" },
  { code: "zh", tag: "zh-Hans", og: "zh_CN", name: "简体中文", home: "/zh/" },
  { code: "ja", tag: "ja", og: "ja_JP", name: "日本語", home: "/ja/" },
  { code: "es", tag: "es", og: "es_ES", name: "Español", home: "/es/" },
  { code: "pt-br", tag: "pt-BR", og: "pt_BR", name: "Português (Brasil)", home: "/pt-br/" },
  { code: "ru", tag: "ru", og: "ru_RU", name: "Русский", home: "/ru/" },
  { code: "de", tag: "de", og: "de_DE", name: "Deutsch", home: "/de/" },
  { code: "fr", tag: "fr", og: "fr_FR", name: "Français", home: "/fr/" },
  { code: "ko", tag: "ko", og: "ko_KR", name: "한국어", home: "/ko/" },
] as const;

export type Locale = (typeof LOCALES)[number];
