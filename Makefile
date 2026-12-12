UUID := display-scenes@gitsoks.github.io
EXT_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)

SOURCES := extension.js prefs.js config.js dbus.js dialog.js prefs_widgets.js

.PHONY: build pack install link uninstall check clean

build: resources.gresource schemas/gschemas.compiled

resources.gresource: resources.xml $(wildcard ui/*.ui)
	glib-compile-resources --target=$@ --sourcedir=. resources.xml

schemas/gschemas.compiled: $(wildcard schemas/*.gschema.xml)
	glib-compile-schemas schemas/

# Zip for extensions.gnome.org / manual installation
pack: build
	gnome-extensions pack --force \
	    --extra-source=config.js --extra-source=dbus.js --extra-source=dialog.js \
	    --extra-source=prefs_widgets.js --extra-source=resources.gresource \
	    --extra-source=ui --extra-source=LICENSE --schema=$(wildcard schemas/*.gschema.xml) .

# Install the packed zip (copy)
install: pack
	gnome-extensions install --force $(UUID).shell-extension.zip

# Development: symlink this checkout into the extensions folder
link: build
	ln -sfn "$(CURDIR)" "$(EXT_DIR)"

uninstall:
	gnome-extensions uninstall $(UUID)

# Syntax check of all modules (no GNOME Shell needed)
check:
	@for f in $(SOURCES); do cp $$f /tmp/_check.mjs && node --check /tmp/_check.mjs || exit 1; done; echo "syntax ok"

clean:
	rm -f resources.gresource schemas/gschemas.compiled *.shell-extension.zip
