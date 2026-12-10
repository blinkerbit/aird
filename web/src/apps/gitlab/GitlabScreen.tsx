// /gitlab: a folder's GitLab link, tickets, comments, merge requests and
// board. The shell routes here only for people who have the GitLab plugin
// (flag gitlab_integration and assignment); the screen still checks, so a
// stale tab says what is wrong instead of failing request by request.
import type { RouteProps } from '@contracts/section';
import { Skeleton } from '@kit/states';
import { t, useMe } from '@shell';
import { registerGitlabIcons } from './icons';
import { GitlabOff, GitlabPage } from './ui/GitlabPage';

registerGitlabIcons();

export default function GitlabScreen({ query }: Readonly<RouteProps>) {
  const me = useMe();
  if (!me) {
    return (
      <div class="gitlab-screen" role="status" aria-label={t('gitlab.status.loading')}>
        <Skeleton lines={4} />
      </div>
    );
  }
  if (me.plugins['gitlab'] !== true) return <GitlabOff isAdmin={me.user.isAdmin} />;
  return <GitlabPage query={query} isAdmin={me.user.isAdmin} />;
}
