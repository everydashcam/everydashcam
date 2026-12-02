// All i18n keys for the project, derived from the English dictionary
// (en.ts). Used for strict typing of t() and compile-time verification that
// every other dictionary contains the exact same key set (via
// `satisfies Record<I18nKey, string>`).
//
// Conventions:
//  - Dot hierarchy (page.title, sidebar.sort.options.date) groups keys by UI
//    area and reads like a path.
//  - Template strings use ICU MessageFormat syntax; parameters are passed as
//    t(key, {n: 5}). Plurals use {n, plural, one {...} few {...} other {...}}
//    - ICU knows Russian plural rules from CLDR.

import type { enDict } from "./en.js";

export type I18nKey = keyof typeof enDict;
