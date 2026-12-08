### Changed

- The first-run analytics step now selects **Don't share** by default. To share usage data, choose it in the setup screen or set `enableAnalytics: true` in `settings.json` ([#8050](https://github.com/bastani-inc/atomic/pull/8050)).
- The version-adoption ping and the provider attribution headers now follow your first-run analytics choice. If you share, Atomic sends them. If you do not share, or you did not make a choice, Atomic does not send them. The `enableInstallTelemetry` setting and `ATOMIC_TELEMETRY` still override this choice ([#8050](https://github.com/bastani-inc/atomic/pull/8050)).
- With no saved analytics choice, Atomic sends no provider attribution headers. This also applies to SDK apps. Set `enableAnalytics` or `enableInstallTelemetry` to send them ([#8050](https://github.com/bastani-inc/atomic/pull/8050)).
- `enableAnalytics` and `enableInstallTelemetry` are now global settings only. Atomic ignores them in a project `settings.json` and shows a warning ([#8050](https://github.com/bastani-inc/atomic/pull/8050)).

### Fixed

- The analytics step of the first-time setup screen now tells you how Atomic stores your choice. Atomic stores a tracking ID only when you share analytics. To change your choice later, edit `enableAnalytics` in the settings file that the screen names. Before this fix, the screen said that Atomic always stored a tracking ID and that you could change the setting anytime. No command or screen changes it ([#8050](https://github.com/bastani-inc/atomic/pull/8050)).
