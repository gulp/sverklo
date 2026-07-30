# Native Sverklo owner unit

This directory contains the reviewable source for the user unit installed at:

```text
/home/gulp/.config/systemd/user/sverklo-owner.service
```

Before installing it, capture the current unit and make a recoverable backup:

```bash
systemctl --user cat sverklo-owner.service
cp --no-clobber --preserve=all \
  /home/gulp/.config/systemd/user/sverklo-owner.service \
  /home/gulp/.config/systemd/user/sverklo-owner.service.pre-native
```

Install only after the source, build, unit, and foreground-owner preflight
passes:

```bash
install -D -m 0644 systemd/sverklo-owner.service \
  /home/gulp/.config/systemd/user/sverklo-owner.service
systemctl --user daemon-reload
systemctl --user enable --now sverklo-owner.service
```

To restore the prior unit:

```bash
systemctl --user disable --now sverklo-owner.service
install -m 0644 \
  /home/gulp/.config/systemd/user/sverklo-owner.service.pre-native \
  /home/gulp/.config/systemd/user/sverklo-owner.service
systemctl --user daemon-reload
```

Do not claim the prior wrapper as a working owner if it still targets the
known-not-ready implementation. Restore project stdio entries only from the
reviewed migration manifest if configuration migration had already begun.
