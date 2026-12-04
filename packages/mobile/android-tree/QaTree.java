// The screen's accessibility tree for the Android emulator, without `uiautomator dump`'s wait for an idle screen: that
// wait fails ("could not get idle state") on any screen that keeps animating (a Wi-Fi scan, a progress bar, a playing
// preview) and costs ~1–3 s on the others. Run as the shell user through app_process (like QaTouch: no app installed,
// no root), it connects UiAutomation, waits briefly for quiet (never fails on it) and prints the same XML as
// `uiautomator dump`, so the engine's parser reads it unchanged. Built to a dex by scripts/android-tree-build.sh.
//
//   CLASSPATH=/data/local/tmp/qa-tree.dex app_process / QaTree [--windows]
//   --windows: every window on screen (app, dialogs, system UI, keyboard) under one <hierarchy>, topmost first.
//   --scroll-back <x> <y> / --scroll-fwd <x> <y>: the scrollable element under that point (the innermost one that can
//   move that way) scrolled a page through accessibility (ACTION_SCROLL_BACKWARD / FORWARD): the same distance every
//   time, however busy the device, and never an overscroll — so never a pull to refresh. Prints "scrolled <class>" or
//   "none" (nothing there can move that way: the list is at its end, or it does not take the action).
import android.app.UiAutomation;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.graphics.Rect;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.lang.reflect.Constructor;
import java.util.List;

public class QaTree {
  public static void main(String[] args) throws Exception {
    // The accessibility client builds its Handler on the main looper, which app_process does not make.
    if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
    boolean windows = args.length > 0 && args[0].equals("--windows");
    HandlerThread t = new HandlerThread("qa-tree"); t.start();
    Class<?> connCls = Class.forName("android.app.UiAutomationConnection"), iconn = Class.forName("android.app.IUiAutomationConnection");
    Constructor<?> cc = connCls.getDeclaredConstructor(); cc.setAccessible(true);
    Constructor<UiAutomation> uc = UiAutomation.class.getDeclaredConstructor(Looper.class, iconn); uc.setAccessible(true);
    UiAutomation ua = uc.newInstance(t.getLooper(), cc.newInstance());
    try { UiAutomation.class.getDeclaredMethod("connect", int.class).invoke(ua, 0); } catch (NoSuchMethodException e) { UiAutomation.class.getDeclaredMethod("connect").invoke(ua); }
    AccessibilityServiceInfo info = ua.getServiceInfo();
    info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
    ua.setServiceInfo(info);
    try { ua.waitForIdle(150, 800); } catch (Exception e) { /* a screen that keeps moving: read it as it is */ }
    if (args.length >= 3 && (args[0].equals("--scroll-back") || args[0].equals("--scroll-fwd"))) {
      int x = Integer.parseInt(args[1]), y = Integer.parseInt(args[2]); boolean back = args[0].equals("--scroll-back");
      AccessibilityNodeInfo root = null;
      for (int i = 0; i < 20 && root == null; i++) { root = ua.getRootInActiveWindow(); if (root == null) Thread.sleep(100); }
      AccessibilityNodeInfo hit = root == null ? null : scrollableAt(root, x, y, back ? AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD.getId() : AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD.getId(), 0);
      boolean done = hit != null && hit.performAction(back ? AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD : AccessibilityNodeInfo.ACTION_SCROLL_FORWARD);
      System.out.println(done ? "scrolled " + hit.getClassName() : "none");
      ua.getClass().getDeclaredMethod("disconnect").invoke(ua);
      t.quitSafely(); System.exit(0);
    }
    StringBuilder sb = new StringBuilder("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">");
    if (windows) {
      List<AccessibilityWindowInfo> ws = ua.getWindows();
      for (int i = ws.size() - 1; i >= 0; i--) { AccessibilityNodeInfo r = ws.get(i).getRoot(); if (r != null) dump(r, 0, sb); }
    } else {
      AccessibilityNodeInfo root = null;
      for (int i = 0; i < 20 && root == null; i++) { root = ua.getRootInActiveWindow(); if (root == null) Thread.sleep(100); }
      if (root != null) {
        dump(root, 0, sb);
        // Two panes of one app side by side (tablets: Settings' list and the page it opened, Android 12L+ activity
        // embedding): each pane is its own window and only the focused one is "active" — the page beside it is read too
        // (android-34-tablet 2026-10-29: Settings' Network page never showed while the list kept the focus). Only the same
        // app's windows that do not overlap the active one: a dialog over the app keeps reading as the dialog alone.
        try {
          Rect ab = new Rect(); root.getBoundsInScreen(ab); CharSequence pkg = root.getPackageName();
          for (AccessibilityWindowInfo w : ua.getWindows()) {
            if (w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
            AccessibilityNodeInfo r = w.getRoot(); if (r == null || pkg == null || !pkg.equals(r.getPackageName())) continue;
            Rect b = new Rect(); r.getBoundsInScreen(b); if (b.isEmpty() || Rect.intersects(b, ab)) continue;
            dump(r, 0, sb);
          }
        } catch (Exception e) { /* windows not available: the active one alone */ }
      }
    }
    sb.append("</hierarchy>");
    System.out.println(sb);
    ua.getClass().getDeclaredMethod("disconnect").invoke(ua);
    t.quitSafely(); System.exit(0);
  }

  static void dump(AccessibilityNodeInfo n, int index, StringBuilder sb) {
    Rect b = new Rect(); n.getBoundsInScreen(b);
    sb.append("<node index=\"").append(index).append('"')
      .append(" text=\"").append(esc(n.getText())).append('"')
      .append(" resource-id=\"").append(esc(n.getViewIdResourceName())).append('"')
      .append(" class=\"").append(esc(n.getClassName())).append('"')
      .append(" package=\"").append(esc(n.getPackageName())).append('"')
      .append(" content-desc=\"").append(esc(n.getContentDescription())).append('"')
      .append(" checkable=\"").append(n.isCheckable()).append('"').append(" checked=\"").append(n.isChecked()).append('"')
      .append(" clickable=\"").append(n.isClickable()).append('"').append(" enabled=\"").append(n.isEnabled()).append('"')
      .append(" focusable=\"").append(n.isFocusable()).append('"').append(" focused=\"").append(n.isFocused()).append('"')
      .append(" scrollable=\"").append(n.isScrollable()).append('"').append(" long-clickable=\"").append(n.isLongClickable()).append('"')
      .append(" password=\"").append(n.isPassword()).append('"').append(" selected=\"").append(n.isSelected()).append('"')
      .append(" visible-to-user=\"").append(n.isVisibleToUser()).append('"')
      .append(" bounds=\"[").append(b.left).append(',').append(b.top).append("][").append(b.right).append(',').append(b.bottom).append("]\"");
    int c = n.getChildCount();
    if (c == 0) { sb.append("/>"); return; }
    sb.append('>');
    for (int i = 0; i < c; i++) { AccessibilityNodeInfo k = n.getChild(i); if (k != null && k.isVisibleToUser()) dump(k, i, sb); }
    sb.append("</node>");
  }

  /** The innermost element containing (x, y) that offers the action (a scroll that way is still possible). */
  static AccessibilityNodeInfo scrollableAt(AccessibilityNodeInfo n, int x, int y, int action, int depth) {
    if (depth > 60) return null;
    Rect b = new Rect(); n.getBoundsInScreen(b); if (!b.contains(x, y)) return null;
    for (int i = 0; i < n.getChildCount(); i++) { AccessibilityNodeInfo k = n.getChild(i); if (k == null) continue; AccessibilityNodeInfo h = scrollableAt(k, x, y, action, depth + 1); if (h != null) return h; }
    for (AccessibilityNodeInfo.AccessibilityAction a : n.getActionList()) if (a.getId() == action) return n;
    return null;
  }
  static String esc(CharSequence s) {
    if (s == null) return "";
    StringBuilder o = new StringBuilder();
    for (int i = 0; i < s.length(); i++) {
      char ch = s.charAt(i);
      switch (ch) { case '&': o.append("&amp;"); break; case '<': o.append("&lt;"); break; case '>': o.append("&gt;"); break; case '"': o.append("&quot;"); break; case '\'': o.append("&apos;"); break;
        default: if (ch < 0x20 && ch != '\n' && ch != '\t') o.append(' '); else o.append(ch); }
    }
    return o.toString();
  }
}
