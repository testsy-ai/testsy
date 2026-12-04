// qa-simkit: what a booted iOS Simulator can do that simctl, AXe and XCTest do not offer. One JSON line per call.
//
//   qa-simkit press <udid> <x> <y>          an accessibility press (VoiceOver's "activate") on the element at a point
//   qa-simkit memory-warning <udid>         the system's memory warning to the apps (Simulator's Debug menu item)
//   qa-simkit button <udid> volume-up|volume-down   a hardware volume button press
//
// press: a synthesized touch is not always taken — once pulled down, Notification Center is UI-locked and SpringBoard
// drops a synthesized tap on a notification card, while an accessibility press on it opens the app (Device Hub's click
// goes that way; probe 2026-10-27). It travels the translator Device Hub, idb and AXe read the screen by
// (AccessibilityPlatformTranslation), answered by the simulator through CoreSimulator.
// memory-warning: -[SimDevice simulateMemoryWarning] (what idb's simulate-memory-warning calls).
// button: SimulatorKit's IndigoHIDMessageForHIDArbitrary on the HID consumer page (0x0C: 0xE9 volume up, 0xEA down),
// to the digitizer service, sent through SimDeviceLegacyHIDClient — the route idb uses; XCTest presses volume only on
// a real device.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>

typedef id (^AXPCallback)(id request);
@interface QADelegate : NSObject
@property (nonatomic, strong) id device;
@end
@implementation QADelegate
- (AXPCallback)accessibilityTranslationDelegateBridgeCallbackWithToken:(NSString *)token {
  id device = self.device;
  return ^id(id request) {
    if (!request) return nil;
    [request setValue:@0 forKey:@"clientType"];
    __block id answer = nil; dispatch_semaphore_t done = dispatch_semaphore_create(0);
    dispatch_queue_t q = dispatch_queue_create("qa.simkit.reply", DISPATCH_QUEUE_SERIAL);
    void (^handler)(id) = ^(id response) { answer = response; dispatch_semaphore_signal(done); };
    ((void (*)(id, SEL, id, dispatch_queue_t, id))objc_msgSend)(device, NSSelectorFromString(@"sendAccessibilityRequestAsync:completionQueue:completionHandler:"), request, q, handler);
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10 * NSEC_PER_SEC))) != 0) return ((id (*)(id, SEL))objc_msgSend)(NSClassFromString(@"AXPTranslatorResponse"), NSSelectorFromString(@"emptyResponse"));
    return answer;
  };
}
- (CGRect)accessibilityTranslationConvertPlatformFrameToSystem:(CGRect)rect withToken:(NSString *)token { return rect; }
- (id)accessibilityTranslationRootParentWithToken:(NSString *)token { return nil; }
@end

static void out(NSDictionary *d) { NSData *j = [NSJSONSerialization dataWithJSONObject:d options:0 error:nil]; printf("%s\n", [[NSString alloc] initWithData:j encoding:NSUTF8StringEncoding].UTF8String); fflush(stdout); }
static id msg0(id o, NSString *sel) { return ((id (*)(id, SEL))objc_msgSend)(o, NSSelectorFromString(sel)); }
static NSString *developerDir(void) { return NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"] ?: @"/Applications/Xcode.app/Contents/Developer"; }

static id simDevice(NSString *udid, NSString **why) {
  if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) { *why = @"CoreSimulator not loaded"; return nil; }
  NSError *err = nil;
  id ctx = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(NSClassFromString(@"SimServiceContext"), NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), developerDir(), &err);
  id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(ctx, NSSelectorFromString(@"defaultDeviceSetWithError:"), &err);
  id device = [[set valueForKey:@"devicesByUDID"] objectForKey:[[NSUUID alloc] initWithUUIDString:udid]];
  if (!device) *why = [NSString stringWithFormat:@"no simulator %@ (%@)", udid, err.localizedDescription ?: @""];
  return device;
}

static int press(id device, CGPoint p) {
  if (!dlopen("/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/AccessibilityPlatformTranslation", RTLD_NOW)) { out(@{@"ok": @NO, @"error": @"AccessibilityPlatformTranslation not loaded"}); return 1; }
  id translator = msg0(NSClassFromString(@"AXPTranslator"), @"sharedInstance");
  QADelegate *delegate = [QADelegate new]; delegate.device = device;
  [translator setValue:@YES forKey:@"supportsDelegateTokens"];
  [translator setValue:@YES forKey:@"accessibilityEnabled"];
  ((void (*)(id, SEL, id))objc_msgSend)(translator, NSSelectorFromString(@"setBridgeTokenDelegate:"), delegate);
  NSString *token = [NSUUID UUID].UUIDString;
  id translation = ((id (*)(id, SEL, CGPoint, unsigned int, id))objc_msgSend)(translator, NSSelectorFromString(@"objectAtPoint:displayId:bridgeDelegateToken:"), p, 0, token);
  if (!translation) { out(@{@"ok": @NO, @"error": @"nothing at that point"}); return 1; }
  [translation setValue:token forKey:@"bridgeDelegateToken"];
  id element = ((id (*)(id, SEL, id))objc_msgSend)(translator, NSSelectorFromString(@"macPlatformElementFromTranslation:"), translation);
  // The deepest element at the point is often a text inside the control: the press goes to the nearest one that takes it.
  NSString *firstLabel = nil; int tried = 0;
  for (id e = element; e && tried < 8; e = msg0(e, @"accessibilityParent"), tried++) {
    id t = [e valueForKey:@"translation"]; if (t) [t setValue:token forKey:@"bridgeDelegateToken"];
    NSString *label = msg0(e, @"accessibilityLabel"); if (!firstLabel) firstLabel = label;
    NSArray *actions = msg0(e, @"accessibilityActionNames") ?: @[];
    if ([actions containsObject:@"AXPress"]) {
      BOOL ok = ((BOOL (*)(id, SEL))objc_msgSend)(e, NSSelectorFromString(@"accessibilityPerformPress"));
      out(@{@"ok": @(ok), @"label": label ?: @"", @"actions": actions, @"tried": @(tried + 1)}); return ok ? 0 : 1;
    }
  }
  out(@{@"ok": @NO, @"label": firstLabel ?: @"", @"error": @"no element at that point takes a press", @"tried": @(tried)}); return 1;
}

static int memoryWarning(id device) {
  if (![device respondsToSelector:NSSelectorFromString(@"simulateMemoryWarning")]) { out(@{@"ok": @NO, @"error": @"SimDevice has no simulateMemoryWarning"}); return 1; }
  ((void (*)(id, SEL))objc_msgSend)(device, NSSelectorFromString(@"simulateMemoryWarning"));
  out(@{@"ok": @YES}); return 0;
}

static int button(id device, NSString *which) {
  unsigned page = 0x0C, usage = [which isEqualToString:@"volume-up"] ? 0xE9 : [which isEqualToString:@"volume-down"] ? 0xEA : 0;
  if ([which hasPrefix:@"hid:"]) { NSArray *p = [which componentsSeparatedByString:@":"]; if (p.count == 3) { page = (unsigned)strtoul([p[1] UTF8String], NULL, 0); usage = (unsigned)strtoul([p[2] UTF8String], NULL, 0); } } // probes
  if (!usage) { out(@{@"ok": @NO, @"error": @"button: volume-up or volume-down"}); return 2; }
  NSString *kit = [[developerDir() stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"];
  void *sk = dlopen(kit.UTF8String, RTLD_NOW);
  if (!sk) { out(@{@"ok": @NO, @"error": [NSString stringWithFormat:@"SimulatorKit not loaded (%s)", dlerror()]}); return 1; }
  void *(*arbitrary)(int, unsigned, unsigned, int) = (void *(*)(int, unsigned, unsigned, int))dlsym(sk, "IndigoHIDMessageForHIDArbitrary");
  Class cls = objc_lookUpClass("SimulatorKit.SimDeviceLegacyHIDClient");
  if (!arbitrary || !cls) { out(@{@"ok": @NO, @"error": @"SimulatorKit HID builder or client not found"}); return 1; }
  NSError *err = nil;
  id client = ((id (*)(id, SEL, id, NSError **))objc_msgSend)([cls alloc], NSSelectorFromString(@"initWithDevice:error:"), device, &err);
  if (!client) { out(@{@"ok": @NO, @"error": [NSString stringWithFormat:@"HID client: %@", err.localizedDescription ?: @"nil"]}); return 1; }
  dispatch_queue_t q = dispatch_queue_create("qa.simkit.hid", DISPATCH_QUEUE_SERIAL);
  __block NSError *failed = nil;
  for (int direction = 1; direction <= 2; direction++) { // 1 down, 2 up
    const char *t = getenv("QA_SIMKIT_HID_TARGET"); int target = t ? (int)strtol(t, NULL, 0) : 0x32; // ButtonEventTargetDigitizer
    void *message = arbitrary(target, page, usage, direction);
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    void (^completion)(NSError *) = ^(NSError *e) { if (e) failed = e; dispatch_semaphore_signal(done); };
    ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, id))objc_msgSend)(client, NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:"), message, YES, q, completion);
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
    if (direction == 1) usleep(100000);
  }
  if (failed) { out(@{@"ok": @NO, @"error": failed.localizedDescription ?: @"send failed"}); return 1; }
  out(@{@"ok": @YES, @"button": which}); return 0;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 3) { fprintf(stderr, "usage: qa-simkit press <udid> <x> <y> | memory-warning <udid> | button <udid> volume-up|volume-down\n"); return 2; }
    NSString *cmd = @(argv[1]), *why = nil; id device = simDevice(@(argv[2]), &why);
    if (!device) { out(@{@"ok": @NO, @"error": why ?: @"no simulator"}); return 1; }
    if ([cmd isEqualToString:@"press"] && argc >= 5) return press(device, CGPointMake(atof(argv[3]), atof(argv[4])));
    if ([cmd isEqualToString:@"memory-warning"]) return memoryWarning(device);
    if ([cmd isEqualToString:@"button"] && argc >= 4) return button(device, @(argv[3]));
    out(@{@"ok": @NO, @"error": [NSString stringWithFormat:@"unknown command %@", cmd]}); return 2;
  }
}
