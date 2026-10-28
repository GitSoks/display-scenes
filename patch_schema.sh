sed -i '/<key name="boot-startup-config-name" type="s">/i \
    <key name="auto-apply-hotplug" type="b">\
      <default>false</default>\
      <summary>Whether to automatically apply matching configuration (and its actions) when monitors are connected/disconnected.</summary>\
    </key>' schemas/org.gnome.shell.extensions.display-configuration-switcher-custom-sokolowski.gschema.xml
glib-compile-schemas schemas/
