// Entry for the list preview (built as `public-lists`). The server renders
// <div id="app" data-section="lists-preview" data-list=… [data-item=…]> on
// /lists/<id>/preview (aird/next/lists/preview.py) and loads this with the
// shared app.css. Calendar copies of list lines and meeting invites link here.
import { render } from 'preact';
import { currentLanguage, setLanguage } from '@lib/i18n';
import { Preview } from './Preview';

const SPACES = ['core', 'public-lists'];
const ID = /^[A-Za-z0-9_-]{1,64}$/;

async function start(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const list = root.dataset['list'] ?? '';
  const item = root.dataset['item'] ?? '';
  // Words first, so the first frame is already in the visitor's language.
  await setLanguage(navigator.language.split('-')[0] ?? 'en', { spaces: SPACES }).catch(() => undefined);
  document.documentElement.lang = currentLanguage();
  root.replaceChildren();
  render(<Preview list={ID.test(list) ? list : ''} item={ID.test(item) ? item : ''} />, root);
}

void start();
