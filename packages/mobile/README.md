# @testsy-ai/mobile

**Plain-language tests for mobile apps, on the emulator or simulator on your own computer.**

Describe what to test. Testsy installs your app, plans a checklist from your words, works through the app on the
device, and an independent verifier decides each check from the screen and the value it read. You get a report with
the screenshot behind every check and a review video of the run.

| Platform | Runs on | Needs |
| --- | --- | --- |
| Android | Windows, macOS, Linux | the Android SDK (adb, an emulator or a plugged-in phone) |
| iOS | macOS | Xcode with an iPhone Simulator, and [AXe](https://github.com/cameroncooke/AXe) |

There is no Mac requirement for Android: the engine talks to the device through adb only. On Windows or Linux, an iOS
app needs a cloud phone instead (the hosted service).

This package is new. Android is the first platform it supports; iOS works on a Mac but is less tested here.

## Quick start (Android)

Needs Node.js 22.14 or later, the Android SDK, and an OpenAI API key (or another model: see below).

```sh
npm install -D @testsy-ai/testsy @testsy-ai/mobile
npx testsy-mobile doctor
```

(The mobile engine uses the web package's model clients and report page, so it needs both.)

`doctor` lists what it found: adb, the emulator and its virtual devices (AVDs), and the optional tools. Start an
emulator from Android Studio's Device Manager (or name its AVD in `device.name` and the run starts it), then write a
request:

```json
{
  "platform": "android",
  "build": "app/build/outputs/apk/debug/app-debug.apk",
  "appId": "com.example.shop",
  "adapter": "adb",
  "scenario": "Sign in with demo@example.test / demo123, add Product A to the cart twice, and check the cart shows 2 units and a $20.00 subtotal."
}
```

```sh
export OPENAI_API_KEY=sk-...
npx testsy-mobile run --request shop.json
```

The run prints each step and ends with the verdict and its folder: `report.html` (every check with its proof),
`result.json`, the screenshots and the review video.

`adapter` is how the engine reads and drives the screen. `adb` needs nothing beyond the SDK. `maestro` (the default
when the request names none) uses [Maestro](https://maestro.dev) for taps and screen reads and needs Java.

## Models

The model is chosen as for a web test: `TESTSY_MODEL=anthropic/claude-haiku-5-5` (with `ANTHROPIC_API_KEY`),
`openrouter/...`, `ollama/...`, or any OpenAI-compatible API. Each run has a dollar cap (`limits.maxCostUsd`, $0.25 by
default) and keeps its usage in its own folder. Mobile runs have been measured with the default model only so far.

## Commands

```
testsy-mobile doctor                              what this computer has for Android and iOS
testsy-mobile run --request <file> [--out <dir>] [--adapter adb|maestro|axe]
testsy-mobile report --run <dir>                  rebuild report.json / report.html from a run
testsy-mobile render --run <dir>                  the review video and touch overlay of a run
testsy-mobile compile-lock --cold <run dir>       a passed run as a replay lock (warm runs)
testsy-mobile conformance --request <file> --adapters adb,maestro
```

A request with `script` steps (tap, type, swipe, check) runs them exactly, with no model at all.

## What is not here

The hosted service adds a device pool with a fresh phone per run, slim iPhone Simulators, cloud phones for iOS from any
OS, traffic from other countries, and a live view of the run. Those need servers and stay there.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
