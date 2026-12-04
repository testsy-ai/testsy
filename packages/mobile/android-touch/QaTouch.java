// Multi-finger touch for the Android emulator without root: run as the shell user through app_process (the shell may
// inject input, like `adb shell input`), building real multi-pointer MotionEvents. Used for pinch, a reliable double
// tap and long-press-then-drag. Built to a dex by scripts/android-touch-build.sh; embedded in the engine.
//
//   CLASSPATH=/data/local/tmp/qa-touch.dex app_process / QaTouch <frame> <frame> ...
//   ... app_process / QaTouch --clip <text>      puts the text on the clipboard (the shell has no command for it)
//   ... app_process / QaTouch --clip-get         prints the clipboard text as "clip64 <base64>" ("clip none" when empty):
//       the clipboard service lets com.android.shell read in the background (checked on Android 15, 2026-10-28)
//   ... app_process / QaTouch --fling <x0> <y0> <x1> <y1> <ms> <steps>   one finger, a straight stroke whose events carry
//       evenly spaced times (down, <steps> moves, up over <ms>), each sent when its time comes: the velocity Android reads from
//       them (VelocityTracker works on the events' own times) is the same however busy the device is, so the fling
//       carries the list the same distance every time (a stroke timed by sleeping between events wobbles with the load)
//   ... QaTouch --fling <x0> <y0> <x1> <y1> <ms> <steps> <holdMs>   the same stroke, then the finger held still holdMs
//       (one more event at the end point, holdMs later) before it lifts: no velocity at the lift, so the list stops
//       where the finger stopped — a drag of an exact distance, whatever the speed or the load
// A frame is "<waitMs>:<finger0>:<finger1>..." where a finger is "x,y" (display pixels) or "-" (lifted). Each frame
// sends the pointer changes since the previous one (DOWN / POINTER_DOWN, MOVE, POINTER_UP / UP), then waits.
import android.content.ClipData;
import android.os.IBinder;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.MotionEvent;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;

public class QaTouch {
  static Object im; static Method inject;
  static long downTime;

  public static void main(String[] args) throws Exception {
    if (args.length >= 2 && args[0].equals("--clip")) { setClip(args[1]); return; }
    if (args.length >= 1 && args[0].equals("--clip-get")) { getClip(); return; }
    Class<?> c;
    boolean flingMode = args.length >= 7 && args[0].equals("--fling");
    try { c = Class.forName("android.hardware.input.InputManagerGlobal"); } catch (ClassNotFoundException e) { c = Class.forName("android.hardware.input.InputManager"); }
    im = c.getMethod("getInstance").invoke(null);
    inject = c.getMethod("injectInputEvent", InputEvent.class, int.class);
    if (flingMode) { fling(Float.parseFloat(args[1]), Float.parseFloat(args[2]), Float.parseFloat(args[3]), Float.parseFloat(args[4]), Long.parseLong(args[5]), Integer.parseInt(args[6]), args.length >= 8 ? Long.parseLong(args[7]) : 0); return; }
    float[][] cur = new float[10][]; // active finger positions by slot (null = up)
    for (String frame : args) {
      String[] parts = frame.split(":");
      long wait = Long.parseLong(parts[0]);
      float[][] next = new float[10][];
      for (int i = 1; i < parts.length && i <= 10; i++) if (!parts[i].equals("-")) { String[] xy = parts[i].split(","); next[i - 1] = new float[] { Float.parseFloat(xy[0]), Float.parseFloat(xy[1]) }; }
      // Lifts first (positions as they were), then moves of fingers that stay, then new fingers.
      for (int s = 0; s < 10; s++) if (cur[s] != null && next[s] == null) { send(cur, s, false); cur[s] = null; }
      boolean moved = false;
      for (int s = 0; s < 10; s++) if (cur[s] != null && next[s] != null && (cur[s][0] != next[s][0] || cur[s][1] != next[s][1])) { cur[s] = next[s]; moved = true; }
      if (moved) send(cur, -1, false);
      for (int s = 0; s < 10; s++) if (cur[s] == null && next[s] != null) { cur[s] = next[s]; send(cur, s, true); }
      if (wait > 0) Thread.sleep(wait);
    }
    for (int s = 0; s < 10; s++) if (cur[s] != null) { send(cur, s, false); cur[s] = null; }
  }

  /** One-finger stroke with evenly spaced event times, ending now (the times are in the past, so none is dropped as
   *  early), injected back to back. */
  static void fling(float x0, float y0, float x1, float y1, long ms, int steps, long hold) throws Exception {
    // Each event carries the time we set (start + its offset), and is sent when that time comes: the times stay ours
    // whatever the load (a late send changes nothing in them), and the moves reach the app spread over its frames. Sent
    // all at once with past times, the moves came in one batch: a View-based ScrollView (React Native) took the whole
    // travel as its touch slop and moved 0 rows on every drag with a hold (drag7 probe, 2026-11-02); Compose read the
    // batch's history and moved.
    long start = SystemClock.uptimeMillis() + 20;
    MotionEvent.PointerProperties[] props = { new MotionEvent.PointerProperties() }; props[0].id = 0; props[0].toolType = MotionEvent.TOOL_TYPE_FINGER;
    int last = hold > 0 ? steps + 2 : steps + 1; // the up; with a hold, one more move (the end point, holdMs later) before it
    for (int i = 0; i <= last; i++) {
      int k = Math.min(i, steps); float t = k / (float) steps;
      long when = i > steps ? start + ms + hold : start + Math.round(ms * (double) k / steps);
      long wait = when - SystemClock.uptimeMillis(); if (wait > 0) Thread.sleep(wait);
      MotionEvent.PointerCoords[] co = { new MotionEvent.PointerCoords() }; co[0].x = x0 + (x1 - x0) * t; co[0].y = y0 + (y1 - y0) * t; co[0].pressure = 1f; co[0].size = 1f;
      int action = i == 0 ? MotionEvent.ACTION_DOWN : i == last ? MotionEvent.ACTION_UP : MotionEvent.ACTION_MOVE;
      MotionEvent e = MotionEvent.obtain(start, when, action, 1, props, co, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
      inject.invoke(im, e, i == last ? 2 : 0); e.recycle(); // the up waits for its dispatch (INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH)
    }
  }

  /** IClipboard.setPrimaryClip through the service binder; its parameters differ by Android version, so they are filled
   *  by type (the calling package for the first String, user/device 0 for ints, null otherwise). */
  static void setClip(String text) throws Exception {
    IBinder b = (IBinder) Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "clipboard");
    Object cb = Class.forName("android.content.IClipboard$Stub").getMethod("asInterface", IBinder.class).invoke(null, b);
    ClipData data = ClipData.newPlainText("qa", text);
    for (Method m : cb.getClass().getMethods()) {
      if (!m.getName().equals("setPrimaryClip")) continue;
      Class<?>[] p = m.getParameterTypes(); Object[] a = new Object[p.length]; boolean pkg = false;
      for (int i = 0; i < p.length; i++) {
        if (p[i] == ClipData.class) a[i] = data;
        else if (p[i] == String.class) { a[i] = pkg ? null : "com.android.shell"; pkg = true; }
        else if (p[i] == int.class) a[i] = 0;
        else a[i] = null;
      }
      m.invoke(cb, a); System.out.println("clip set"); return;
    }
    throw new RuntimeException("no setPrimaryClip");
  }

  /** IClipboard.getPrimaryClip as the shell, parameters filled by type like setClip. */
  static void getClip() throws Exception {
    IBinder b = (IBinder) Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "clipboard");
    Object cb = Class.forName("android.content.IClipboard$Stub").getMethod("asInterface", IBinder.class).invoke(null, b);
    for (Method m : cb.getClass().getMethods()) {
      if (!m.getName().equals("getPrimaryClip")) continue;
      Class<?>[] p = m.getParameterTypes(); Object[] a = new Object[p.length]; boolean pkg = false;
      for (int i = 0; i < p.length; i++) {
        if (p[i] == String.class) { a[i] = pkg ? null : "com.android.shell"; pkg = true; }
        else if (p[i] == int.class) a[i] = 0;
        else a[i] = null;
      }
      ClipData d = (ClipData) m.invoke(cb, a);
      CharSequence t = d == null || d.getItemCount() == 0 ? null : d.getItemAt(0).getText();
      if (t == null) { System.out.println("clip none"); return; }
      System.out.println("clip64 " + android.util.Base64.encodeToString(t.toString().getBytes("UTF-8"), android.util.Base64.NO_WRAP)); return;
    }
    throw new RuntimeException("no getPrimaryClip");
  }

  /** One event for the active fingers; slot >= 0 with down/up = that finger's POINTER_DOWN/UP (DOWN/UP when alone). */
  static void send(float[][] cur, int slot, boolean down) throws Exception {
    List<Integer> ids = new ArrayList<>();
    for (int s = 0; s < 10; s++) if (cur[s] != null) ids.add(s);
    int n = ids.size(); if (n == 0) return;
    MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[n];
    MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[n];
    int index = 0;
    for (int i = 0; i < n; i++) {
      int s = ids.get(i); if (s == slot) index = i;
      props[i] = new MotionEvent.PointerProperties(); props[i].id = s; props[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
      coords[i] = new MotionEvent.PointerCoords(); coords[i].x = cur[s][0]; coords[i].y = cur[s][1]; coords[i].pressure = 1f; coords[i].size = 1f;
    }
    long now = SystemClock.uptimeMillis();
    int action;
    if (slot < 0) action = MotionEvent.ACTION_MOVE;
    else if (n == 1) { action = down ? MotionEvent.ACTION_DOWN : MotionEvent.ACTION_UP; if (down) downTime = now; }
    else action = (down ? MotionEvent.ACTION_POINTER_DOWN : MotionEvent.ACTION_POINTER_UP) | (index << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
    MotionEvent e = MotionEvent.obtain(downTime, now, action, n, props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
    inject.invoke(im, e, 0); // INJECT_INPUT_EVENT_MODE_ASYNC
    e.recycle();
  }
}
