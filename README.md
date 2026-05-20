# Display Configuration Switcher (Sokolowski Edition)

An advanced GNOME Shell extension that allows you to quickly switch between display layouts directly from the Quick Settings menu, with automated system integration actions (wake-on-lan, webhooks, audio switching, and Steam Big Picture management).

This version is a customized and extended edition of the original **Display Configuration Switcher** extension.

## Origins & Credits

This project is a fork of the excellent work by:
* **Original Author:** Christophe Van den Abbeele
* **Original Repository:** [display-configuration-switcher-gnome-extension](https://gitlab.com/knokelmaat/display-configuration-switcher-gnome-extension)

Thank you to Christophe for building the solid foundation for display configuration management in GNOME!

---

## Features (Sokolowski Edition)

In addition to the standard display switching capability, this edition adds:
* **Wake on LAN (WOL):** Send magic packets to power on networked devices when a display profile is loaded.
* **Webhooks:** Trigger HTTP requests (GET/POST) upon profile activation to integrate with home automation systems.
* **Steam Big Picture Integration:** Automatically launch Steam in Big Picture mode when switching to a TV layout, or shut Steam down when returning to standard mode.
* **Smart Audio Output Switcher:** Automatically switch the default PulseAudio/PipeWire audio sink and set volume levels matching your layouts (e.g. automatically moving audio output and setting volume when switching to TV).
* **Smart HDMI Resolver:** Includes a dynamic PCI-matching fallback to resolve fluctuating HDMI audio sink suffix names (e.g. `extra2`) automatically during display hotplugs.

## Installation

1. Clone this repository into your local extensions folder:
   ```bash
   git clone https://git.sokolowski.tech/david/display-configuration-switcher-custom.git ~/.local/share/gnome-shell/extensions/display-configuration-switcher-custom@sokolowski.tech
   ```
2. Compile the settings schema and resources:
   ```bash
   glib-compile-schemas ~/.local/share/gnome-shell/extensions/display-configuration-switcher-custom@sokolowski.tech/schemas/
   glib-compile-resources --target=~/.local/share/gnome-shell/extensions/display-configuration-switcher-custom@sokolowski.tech/resources.gresource --sourcedir=~/.local/share/gnome-shell/extensions/display-configuration-switcher-custom@sokolowski.tech ~/.local/share/gnome-shell/extensions/display-configuration-switcher-custom@sokolowski.tech/resources.xml
   ```
3. Restart GNOME Shell (or log out and log back in on Wayland).
4. Enable the extension using GNOME Extensions app or CLI:
   ```bash
   gnome-extensions enable display-configuration-switcher-custom@sokolowski.tech
   ```
