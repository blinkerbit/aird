// Sample actions, so the command bar and shortcuts have something to show.
import type { ActionDef } from '@contracts/actions';
import { toast } from '@kit/toast';
import { t } from '@shell';

const actions: readonly ActionDef[] = [
  {
    id: 'devkit.toast',
    label: 'devkit.showToast',
    icon: 'bell',
    shortcut: 'shift+t',
    when: (ctx) => ctx.section === 'devkit',
    run: () => {
      toast(t('devkit.toastShown'));
      return Promise.resolve();
    },
  },
];

export default actions;
