export const regionalLocales = [
  ['zh-CN', '简体中文（中国）'], ['en-US', '英语（美国）'], ['en-GB', '英语（英国）'],
  ['de-DE', '德语（德国）'], ['fr-FR', '法语（法国）'], ['ja-JP', '日语（日本）'],
];
export const regionalTimeZones = [...new Set(['UTC', ...(Intl.supportedValuesOf?.('timeZone') ??
  ['Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles'])])];

export function normalizeRegion(input) {
  return {
    locale: regionalLocales.some(([locale]) => locale === input?.locale) ? input.locale : '',
    timeZone: regionalTimeZones.includes(input?.timeZone) ? input.timeZone : '',
  };
}

export function regionFormatters(input) {
  const { locale, timeZone } = normalizeRegion(input);
  const clock = { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: timeZone || undefined };
  const date = new Intl.DateTimeFormat(locale || undefined, { year: 'numeric', month: 'numeric', day: 'numeric', ...clock });
  const time = new Intl.DateTimeFormat(locale || undefined, clock);
  const numbers = new Intl.NumberFormat(locale || undefined);
  return {
    date(value, timeOnly = false) {
      if (value == null) return '—';
      const source = typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
        ? value.replace(' ', 'T') + 'Z' : value;
      const moment = new Date(source);
      return Number.isFinite(moment.getTime()) ? (timeOnly ? time : date).format(moment) : '—';
    },
    number(value) { return Number.isFinite(value) ? numbers.format(value) : '—'; },
  };
}
