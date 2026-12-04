import { getI18n } from '@/lib/i18n/server';
import { I18nProvider } from '@/lib/i18n/client';
import { isAppRequest } from '@/lib/appMode';

// In the app, /combien-coute is a dashboard (components/app/AppPriceDashboard.js,
// 2026-12-04) drawn with the website's market block, whose copy lives under
// `home.market` / `home.prices`. Only the app gets those subtrees; the
// website's pages here render on the server and ship none of it.
const APP_PRICE_NAMESPACES = ['home.market', 'home.prices'];

export default async function PriceGuidesLayout({ children }) {
  if (!(await isAppRequest())) return children;
  const { locale, messages } = await getI18n(APP_PRICE_NAMESPACES);
  return (
    <I18nProvider locale={locale} messages={messages}>
      {children}
    </I18nProvider>
  );
}
