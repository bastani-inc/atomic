### Fixed

- Each subagent completion notice now shows that run's own answer, not the latest run's. When a subagent ran again before an earlier run's notice was delivered, for example when several Intercom messages resumed it in quick succession, that notice showed the later run's answer, and a run that wrote nothing repeated another run's answer ([#7431](https://github.com/bastani-inc/atomic/pull/7431))
