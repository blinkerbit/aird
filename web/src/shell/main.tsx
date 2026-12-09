// Entry point of the new web app. Placeholder until the foundation shell lands:
// it proves the build, the section registry and translations work end to end.
import { render } from 'preact';
import { setLanguage, t } from '@lib/i18n';
import { sections } from './sections.generated';

function App() {
  return (
    <main class="grid min-h-dvh place-items-center bg-base-100 text-base-content">
      <div class="text-center">
        <h1 class="text-2xl font-semibold">{t('core.app.name')}</h1>
        <p class="text-base-content/70">{t('core.shell.sections', { count: sections.length })}</p>
      </div>
    </main>
  );
}

const root = document.getElementById('app');
if (root) {
  void setLanguage(document.documentElement.lang || 'en');
  render(<App />, root);
}
