# A loudspeaker and a screen, and then what was asked for.
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
pulseaudio --daemonize --exit-idle-time=-1 -n --load=module-null-sink --load=module-native-protocol-unix
exec xvfb-run --auto-servernum "$@"
