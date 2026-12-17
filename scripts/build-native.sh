#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "$(uname -s)" != Darwin ]; then
    echo "Sea Shell native capture requires macOS." >&2
    exit 1
fi
mkdir -p native/bin
BUILD_DIR="$(mktemp -d native/bin/.build.XXXXXX)"
trap 'rm -rf "$BUILD_DIR"' EXIT
# The audio handoff both capture helpers share: a lock-free ring the audio
# thread only copies into, and a stdout writer that never waits for its reader.
AUDIO_RING_OBJECT="$BUILD_DIR/audio-ring.o"
audio_ring_object() {
    [ -f "$AUDIO_RING_OBJECT" ] || xcrun clang -std=c11 -O2 -Wall -Wextra -Werror \
        -c native/seashell-audio-ring.c -o "$AUDIO_RING_OBJECT"
}
SYSTEM_AUDIO_BINARY=native/bin/seashell-system-audio
if [ ! -x "$SYSTEM_AUDIO_BINARY" ] || \
   [ native/macos-system-audio.swift -nt "$SYSTEM_AUDIO_BINARY" ] || \
   [ native/macos-system-audio-Info.plist -nt "$SYSTEM_AUDIO_BINARY" ] || \
   [ native/seashell-audio-ring.c -nt "$SYSTEM_AUDIO_BINARY" ] || \
   [ native/seashell-audio-ring.h -nt "$SYSTEM_AUDIO_BINARY" ]; then
    # Same pattern as the microphone helper: its own System Audio Recording
    # permission, the same whether the background recorder or a terminal starts it.
    audio_ring_object
    xcrun swiftc native/macos-system-audio.swift "$AUDIO_RING_OBJECT" -O -module-name SeashellSystemAudio \
        -import-objc-header native/seashell-audio-ring.h \
        -framework AVFoundation -framework AudioToolbox -framework CoreAudio \
        -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
        -Xlinker native/macos-system-audio-Info.plist \
        -o "$BUILD_DIR/seashell-system-audio"
    codesign --force --sign - --identifier com.humain.seashell.system-audio "$BUILD_DIR/seashell-system-audio" 2>/dev/null
    mv -f "$BUILD_DIR/seashell-system-audio" "$SYSTEM_AUDIO_BINARY"
fi
MEETING_SIGNALS_BINARY=native/bin/seashell-meeting-signals
if [ ! -x "$MEETING_SIGNALS_BINARY" ] || \
   [ native/macos-meeting-signals.swift -nt "$MEETING_SIGNALS_BINARY" ]; then
    xcrun swiftc native/macos-meeting-signals.swift -O \
        -framework AppKit -framework CoreAudio -o "$BUILD_DIR/seashell-meeting-signals"
    mv -f "$BUILD_DIR/seashell-meeting-signals" "$MEETING_SIGNALS_BINARY"
fi
MEETING_ACCESSIBILITY_BINARY=native/bin/seashell-meeting-accessibility
if [ ! -x "$MEETING_ACCESSIBILITY_BINARY" ] || \
   [ native/macos-meeting-accessibility.swift -nt "$MEETING_ACCESSIBILITY_BINARY" ]; then
    xcrun swiftc native/macos-meeting-accessibility.swift -O \
        -framework AppKit -framework ApplicationServices \
        -o "$BUILD_DIR/seashell-meeting-accessibility"
    mv -f "$BUILD_DIR/seashell-meeting-accessibility" "$MEETING_ACCESSIBILITY_BINARY"
fi
MICROPHONE_BINARY=native/bin/seashell-microphone
if [ ! -x "$MICROPHONE_BINARY" ] || \
   [ native/macos-microphone.swift -nt "$MICROPHONE_BINARY" ] || \
   [ native/macos-microphone-Info.plist -nt "$MICROPHONE_BINARY" ] || \
   [ native/seashell-audio-ring.c -nt "$MICROPHONE_BINARY" ] || \
   [ native/seashell-audio-ring.h -nt "$MICROPHONE_BINARY" ]; then
    # The embedded Info.plist supplies the usage string macOS requires before
    # it will ask for Microphone access on this helper's own behalf. A fixed
    # module name keeps the build reproducible: macOS ties that permission to
    # the code hash, so identical sources must yield identical bytes.
    audio_ring_object
    xcrun swiftc native/macos-microphone.swift "$AUDIO_RING_OBJECT" -O -module-name SeashellMicrophone \
        -import-objc-header native/seashell-audio-ring.h \
        -framework AVFoundation -framework AudioToolbox -framework CoreAudio \
        -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
        -Xlinker native/macos-microphone-Info.plist \
        -o "$BUILD_DIR/seashell-microphone"
    codesign --force --sign - --identifier com.humain.seashell.microphone "$BUILD_DIR/seashell-microphone" 2>/dev/null
    mv -f "$BUILD_DIR/seashell-microphone" "$MICROPHONE_BINARY"
fi
CALENDAR_BINARY=native/bin/seashell-calendar
if [ ! -x "$CALENDAR_BINARY" ] || \
   [ native/macos-calendar.swift -nt "$CALENDAR_BINARY" ] || \
   [ native/macos-calendar-Info.plist -nt "$CALENDAR_BINARY" ]; then
    # Same pattern as the microphone helper: its own Calendars permission.
    xcrun swiftc native/macos-calendar.swift -O -module-name SeashellCalendar \
        -framework EventKit \
        -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
        -Xlinker native/macos-calendar-Info.plist \
        -o "$BUILD_DIR/seashell-calendar"
    codesign --force --sign - --identifier com.humain.seashell.calendar "$BUILD_DIR/seashell-calendar" 2>/dev/null
    mv -f "$BUILD_DIR/seashell-calendar" "$CALENDAR_BINARY"
fi
SCREEN_CAPTURE_BINARY=native/bin/seashell-screen-capture
if [ ! -x "$SCREEN_CAPTURE_BINARY" ] || \
   [ native/macos-screen-capture.swift -nt "$SCREEN_CAPTURE_BINARY" ] || \
   [ native/macos-screen-capture-Info.plist -nt "$SCREEN_CAPTURE_BINARY" ]; then
    # Same pattern as the microphone helper: its own Screen Recording
    # permission. Optional: without it, meetings record audio only.
    if xcrun swiftc native/macos-screen-capture.swift -O -module-name SeashellScreenCapture \
        -framework ScreenCaptureKit -framework AVFoundation -framework CoreMedia \
        -framework CoreVideo -framework VideoToolbox -framework CoreGraphics -framework CoreText \
        -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
        -Xlinker native/macos-screen-capture-Info.plist \
        -o "$BUILD_DIR/seashell-screen-capture" >"$BUILD_DIR/screen-capture.log" 2>&1; then
        codesign --force --sign - --identifier com.humain.seashell.screen-capture "$BUILD_DIR/seashell-screen-capture" 2>/dev/null
        mv -f "$BUILD_DIR/seashell-screen-capture" "$SCREEN_CAPTURE_BINARY"
    else
        echo "Meeting video was not built (ScreenCaptureKit needs macOS 12.3+):" >&2
        tail -5 "$BUILD_DIR/screen-capture.log" >&2
    fi
fi
SPEAKERS_BINARY=native/bin/seashell-speakers
if [ ! -x "$SPEAKERS_BINARY" ] || \
   [ native/speakers/Package.swift -nt "$SPEAKERS_BINARY" ] || \
   [ native/speakers/Sources/SeashellSpeakers/main.swift -nt "$SPEAKERS_BINARY" ]; then
    # Speaker separation on the Neural Engine (FluidAudio, pinned). A checkout
    # fetches the release; Homebrew stages its source and sets
    # SEASHELL_FLUIDAUDIO_PATH, so the build never needs the network. Optional:
    # without it Sea Shell uses the Python engine, or none.
    SPEAKERS_PACKAGE=native/speakers
    if [ -n "${SEASHELL_FLUIDAUDIO_PATH:-}" ]; then
        # Offline build from staged source. Leave out the remote pin, and the
        # text-normalization binary target: SwiftPM downloads a declared binary
        # target (87 MB) even when the trait that uses it is off.
        SPEAKERS_PACKAGE="$BUILD_DIR/speakers-package"
        mkdir -p "$SPEAKERS_PACKAGE"
        cp -R native/speakers/Package.swift native/speakers/Sources "$SPEAKERS_PACKAGE/"
        for manifest in "$SEASHELL_FLUIDAUDIO_PATH"/Package*.swift; do
            perl -0pi -e 's/\.(?:binaryTarget|target|trait)\(\s*name:\s*"NemoTextProcessing"(?:[^()]++|(\((?:[^()]++|(?1))*+\)))*+\),?//g; s/(\.default\(enabledTraits: \[)"NemoTextProcessing",\s*/$1/g' "$manifest"
        done
    fi
    # Xcode's own compilers, never a build environment's wrappers: rc41 shipped without speaker separation because
    # Homebrew's (superenv) compiler wrapper broke FluidAudio's C++ target, which builds with Xcode's clang.
    SPEAKERS_PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '/Homebrew/shims' | paste -sd: -)"
    if env PATH="$SPEAKERS_PATH" CC="$(xcrun --find clang)" CXX="$(xcrun --find clang++)" \
        swift build -c release --disable-sandbox --package-path "$SPEAKERS_PACKAGE" \
        --scratch-path native/.build-speakers >"$BUILD_DIR/speakers.log" 2>&1; then
        cp native/.build-speakers/release/SeashellSpeakers "$BUILD_DIR/seashell-speakers"
        codesign --force --sign - --identifier com.humain.seashell.speakers "$BUILD_DIR/seashell-speakers" 2>/dev/null
        mv -f "$BUILD_DIR/seashell-speakers" "$SPEAKERS_BINARY"
    else
        echo "Native speaker separation was not built (Swift 6.2+ and FluidAudio are needed):" >&2
        # The compiler's own errors first: the last lines alone said only "Build failed".
        grep -m 8 -E '(error|fatal error):' "$BUILD_DIR/speakers.log" | grep -v 'error: Build failed' >&2
        tail -3 "$BUILD_DIR/speakers.log" >&2
    fi
fi
