### Fixed

- The analytics step of the first-time setup screen now tells the truth about the tracking ID and the setting. Atomic stores a tracking ID only when you share analytics. To change your choice later, edit `enableAnalytics` in the settings file that the screen names. Before this fix, the screen said that Atomic always stored a tracking ID and that you could change the setting anytime, but no command or screen changes it ([#8050](https://github.com/bastani-inc/atomic/pull/8050)).
