### Fixed

- On Windows, saving a setting while another Atomic process saves settings no longer fails with "EPERM: operation not permitted, mkdir '…settings.json.lock'". Windows reports a lock folder another process is creating or removing as EPERM. The settings lock now waits that out, as the trust and auth locks already did ([#4952](https://github.com/bastani-inc/atomic/issues/4952))
