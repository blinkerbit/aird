import type { RouteProps } from '@contracts/section';
import { t } from '@shell';

export default function ChatScreen(_props: Readonly<RouteProps>) {
  return (
    <section class="chat-screen p-4">
      <h1 class="text-xl font-semibold">{t('chat.title')}</h1>
    </section>
  );
}
