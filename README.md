# Display Scenes

**Switch your whole display setup with one click: monitor layout, audio output, Wake‑on‑LAN, webhooks and Steam Big Picture.**

Display Scenes is a GNOME Shell extension. You save the current monitor arrangement as a *scene* (for example "Desk", "Couch/TV", "Focus"). A scene is added to the Quick Settings menu and can be activated there, with a keyboard shortcut, or automatically when monitors are plugged in. Each scene can also run actions: switch the audio output and volume, wake a TV, call a webhook, start or stop Steam Big Picture.

<p align="center">
  <img src="docs/screenshots/menu.png" alt="Quick Settings menu with three scenes" width="360">
</p>

> Based on [Display Configuration Switcher](https://gitlab.com/knokelmaat/display-configuration-switcher-gnome-extension) by Christophe Van den Abbeele. See [Credits](#credits).

## Features

- **Scenes in Quick Settings:** a "Displays" toggle lists your saved layouts with a thumbnail of the arrangement. The active scene is marked.
- **Complete layouts:** resolution, refresh rate, scale, position, orientation, primary monitor, colour mode and layout mode are stored and restored together.
- **Actions per scene:**
  - **Audio:** switch the default PipeWire/PulseAudio output and set the volume. A fallback resolves HDMI sinks whose names change after a hotplug (for example `…hdmi-stereo-extra2`). Streams that are already playing are moved to the new output.
  - **Steam:** start Big Picture mode, leave it, or shut Steam down.
  - **Wake‑on‑LAN:** broadcast a magic packet, for example to turn on a TV or a console.
  - **Webhook:** send an HTTP `GET`/`POST`/`PUT` request (Home Assistant, ntfy, …).
- **Automation:** apply a scene when GNOME starts, and apply a matching scene automatically when monitors are connected or disconnected. The scene's actions can run on auto-apply as well.
- **Shortcuts:** next/previous scene, Steam Big Picture, and up to 10 direct shortcuts for individual scenes.
- **Login screen:** copy the current layout to GDM (`monitors.xml`), so the login screen uses the same arrangement. This asks for authentication via `pkexec`.
- **Preferences:** rename, duplicate, reorder (drag and drop), update and delete scenes.

| | |
|---|---|
| ![Scenes](docs/screenshots/scenes.png) | ![Actions](docs/screenshots/actions.png) |
| ![Automation](docs/screenshots/automation.png) | ![Shortcuts](docs/screenshots/shortcuts.png) |

## Requirements

- GNOME Shell 46–51 (developed and tested on 51, Wayland)
- Optional, depending on the actions you use:
  - `pactl` (package `pipewire-pulse` or `pulseaudio-utils`) for audio actions
  - `curl` for webhooks
  - `steam` for the Steam actions
  - `polkit` (`pkexec`) for the login screen copy

## Installation

### From source

```bash
git clone https://github.com/GitSoks/display-scenes.git
cd display-scenes
make install          # builds, packs and installs the extension zip
```

Then log out and back in (on Wayland GNOME Shell only discovers new extensions at login) and enable it:

```bash
gnome-extensions enable display-scenes@gitsoks.github.io
```

For development, `make link` symlinks the checkout into `~/.local/share/gnome-shell/extensions/` instead of copying it. `make pack` only creates the zip. It needs `glib-compile-resources` and `gnome-extensions` (package `glib2` / `gnome-shell`).

## Usage

1. Arrange your monitors in *Settings → Displays*.
2. Open Quick Settings, open the **Displays** toggle, and choose **Save Current Layout…**.
3. Repeat for your other setups. Switching later is one click on the scene name.
4. In the preferences, click the gear icon of a scene to add actions.

The default shortcuts are `Ctrl+;` for the next scene and `Ctrl+Shift+;` for the previous one.

## Privacy and security

- Scenes and actions are stored in GSettings (`org.gnome.shell.extensions.display-scenes`) in your user profile. Nothing leaves your computer except what you configure yourself (webhook request, Wake‑on‑LAN broadcast).
- A **webhook URL can contain a secret** (many services put a token in the path). It is stored unencrypted in dconf, like all GNOME settings. The journal only shows the host of a webhook. Keep that in mind when you share `dconf dump` output.
- Webhooks and the Steam shutdown run external programs (`curl`, `steam`). Arguments are passed as an argument list, not through a shell, and the payload is sent with `--data-raw`, so a leading `@` is not read as a file name.
- The login screen copy is the only action that runs as root. It uses `pkexec` with a fixed command and only touches `monitors.xml` in the GDM configuration directory.

## Development

```bash
make check      # syntax check of all modules
make build      # compile the GSettings schema and the UI resources
make clean
```

Because GNOME Shell on Wayland cannot reload extension code in a running session, it helps to test in a nested or headless shell, for example `gnome-shell --headless --wayland --virtual-monitor 1920x1080` in a throw-away `HOME`, with a D-Bus session of its own.

## Credits

This extension is a fork of **[Display Configuration Switcher](https://gitlab.com/knokelmaat/display-configuration-switcher-gnome-extension)** by **Christophe Van den Abbeele** ([also on extensions.gnome.org](https://extensions.gnome.org/extension/7281/display-configuration-switcher/)). The original provides saving and switching of display layouts and the base structure of the extension; thank you for the solid foundation!

It is hosted as a separate repository because the original lives on GitLab. Changes compared with upstream, in short: actions per scene (audio, Steam, Wake‑on‑LAN, webhooks), startup and hotplug auto-apply, per-scene shortcuts, the GDM login screen copy, a reworked preferences window, and the rename to *Display Scenes*. The upstream changes can still be pulled in:

```bash
git remote add upstream https://gitlab.com/knokelmaat/display-configuration-switcher-gnome-extension.git
```

If you only need a plain layout switcher, use the original.

## License

[GPL-3.0-or-later](LICENSE), like the original. The upstream copyright notice (© 2024 Christophe Van den Abbeele) is kept in the source files.
