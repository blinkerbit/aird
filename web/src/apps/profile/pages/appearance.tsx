// Appearance: the colour theme, shown as previews (the account menu has the
// same list). The theme is kept in the aird_theme cookie, so the sign-in pages
// follow it too.
import { THEMES, type ThemeId } from '@kit/tokens';
import { Icon } from '@kit/icons';
import { setTheme, t, theme } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';

export function AppearancePage() {
  const current = theme.value;
  const choose = (id: ThemeId) => {
    if (id === current) return;
    setTheme(id);
    markSaved();
  };
  return (
    <SettingsGroup title={t('profile.appearance.theme')} hint={t('profile.appearance.hint')}>
      <div class="settings-row profile-themes" role="radiogroup" aria-label={t('profile.appearance.theme')}>
        {THEMES.map((one) => (
          <button
            key={one.id}
            type="button"
            role="radio"
            aria-checked={one.id === current}
            class={`profile-theme${one.id === current ? ' is-current' : ''}`}
            onClick={() => choose(one.id)}
          >
            <span class="profile-theme-preview" data-theme={one.id} aria-hidden="true">
              <span class="profile-theme-bar" />
              <span class="profile-theme-line" />
              <span class="profile-theme-line is-short" />
              <span class="profile-theme-dot" />
            </span>
            <span class="profile-theme-name">
              {one.id === current ? <Icon name="check" size={14} /> : <Icon name={one.dark ? 'moon' : 'sun'} size={14} />}
              {t(`core.theme.${one.id}`)}
            </span>
          </button>
        ))}
      </div>
    </SettingsGroup>
  );
}
