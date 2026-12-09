// Entry point of the new web app. The router, layouts and always-on layer grow
// here in the shell step; for now it routes to section screens and mounts the
// kit's toast and dialog hosts.
import { render } from 'preact';
import lazy, { ErrorBoundary } from 'preact-iso/lazy';
import { LocationProvider, Route, Router } from 'preact-iso/router';
import type { RouteProps } from '@contracts/section';
import { DialogHost } from '@kit/dialog';
import { EmptyState } from '@kit/states';
import { Toaster } from '@kit/toast';
import { setLanguage, t } from '@lib/i18n';
import { sections } from './sections.generated';

const staging = document.documentElement.hasAttribute('data-staging');

const routes = sections
  .filter((section) => staging || !section.staging)
  .flatMap((section) => section.routes.map((route) => ({ key: `${section.id}:${route.path}`, path: route.path, component: lazy(route.load) })));

function NotFound(_props: Readonly<Partial<RouteProps>>) {
  return <EmptyState icon="circle-help" title={t('core.shell.notFound')} />;
}

function App() {
  return (
    <LocationProvider>
      <main class="min-h-dvh bg-base-200 text-base-content">
        <ErrorBoundary>
          <Router>
            {[...routes.map((route) => <Route key={route.key} path={route.path} component={route.component} />), <Route key="404" default component={NotFound} />]}
          </Router>
        </ErrorBoundary>
      </main>
      <Toaster />
      <DialogHost />
    </LocationProvider>
  );
}

const root = document.getElementById('app');
if (root) {
  void setLanguage(document.documentElement.lang || 'en').then(() => render(<App />, root));
}
