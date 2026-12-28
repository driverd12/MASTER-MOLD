#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <math.h>

// Single-shot local operations. No listener, event tap, keystroke or click.
static id attribute(AXUIElementRef element, CFStringRef key) {
    if (!element) return nil;
    CFTypeRef raw = NULL;
    if (AXUIElementCopyAttributeValue(element, key, &raw) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(raw);
}

static int report(const char *message) {
    fprintf(stderr, "%s\n", message);
    return 1;
}

static bool coordinate(const char *value, double *out) {
    char *end = NULL;
    *out = strtod(value, &end);
    return end != value && *end == '\0' && isfinite(*out) && *out >= 0;
}

static bool pointerEnabled(void) {
    // Use the same authenticated loopback authority as the desktop tools. A
    // disconnected server or disabled policy must never fall through to a move.
    NSURL *binary = [NSURL fileURLWithPath:NSProcessInfo.processInfo.arguments.firstObject].URLByResolvingSymlinksInPath;
    NSURL *root = binary.URLByDeletingLastPathComponent.URLByDeletingLastPathComponent.URLByDeletingLastPathComponent;
    NSTask *task = [NSTask new];
    task.executableURL = [root URLByAppendingPathComponent:@"scripts/codex_mcp_stdio.sh"];
    task.currentDirectoryURL = root;
    task.arguments = @[@"scripts/mcp_tool_call.mjs", @"--transport", @"http", @"--url", @"http://127.0.0.1:8787/",
                       @"--tool", @"desktop.control", @"--args", @"{}", @"--timeout-ms", @"1500", @"--max-attempts", @"1"];
    NSPipe *out = [NSPipe pipe];
    task.standardOutput = out;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
    task.terminationHandler = ^(NSTask *unused) { (void)unused; dispatch_semaphore_signal(finished); };
    if (![task launchAndReturnError:NULL]) return false;
    if (dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC))) {
        if (task.running) [task terminate];
        return false;
    }
    if (task.terminationStatus != 0) return false;
    NSData *data = out.fileHandleForReading.readDataToEndOfFile;
    NSDictionary *response = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    if (![response isKindOfClass:NSDictionary.class]) return false;
    NSDictionary *state = response[@"state"];
    return [state isKindOfClass:NSDictionary.class] && [state[@"enabled"] isEqual:@YES] &&
           [state[@"allow_act"] isEqual:@YES];
}

static int desktop(int argc, const char *argv[]) {
    BOOL readFocus = argc == 2 && strcmp(argv[1], "frontmost") == 0;
    BOOL move = argc == 5 && strcmp(argv[1], "move") == 0;
    if (!readFocus && !move)
        return report("Usage: macos-desktop frontmost | move BUNDLE_ID WINDOW_X WINDOW_Y");
    if (move && !pointerEnabled()) return report("MASTER-MOLD desktop actuation is disabled or unavailable");
    if (!AXIsProcessTrusted()) return report("Accessibility access unavailable");
    NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!app || !app.localizedName) return report("No foreground application");
    if (move && ![app.bundleIdentifier isEqualToString:@(argv[2])])
        return report("Selected application is not in front");
    id axApp = CFBridgingRelease(AXUIElementCreateApplication(app.processIdentifier));
    AXUIElementRef ax = (__bridge AXUIElementRef)axApp;
    AXUIElementSetMessagingTimeout(ax, 0.25);
    if (readFocus) {
        // System Events uses window 1 for “front window”. A focused sheet can
        // belong to a different window in the same process.
        CFArrayRef rawWindows = NULL;
        if (AXUIElementCopyAttributeValues(ax, kAXWindowsAttribute, 0, 1, &rawWindows) != kAXErrorSuccess)
            return report("Front window unavailable");
        NSArray *windows = CFBridgingRelease(rawWindows);
        NSString *title = windows.count ? attribute((__bridge AXUIElementRef)windows.firstObject, kAXTitleAttribute) : @"";
        if (![title isKindOfClass:NSString.class]) return report("Window title unavailable");
        NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"app_name":app.localizedName, @"window_title":title} options:0 error:NULL];
        if (!json || NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != app.processIdentifier)
            return report("Focus response unavailable");
        fwrite(json.bytes, 1, json.length, stdout);
        return 0;
    }
    id window = attribute(ax, kAXFocusedWindowAttribute);
    AXUIElementRef axWindow = (__bridge AXUIElementRef)window;
    if (!window) return report("Selected application has no focused window");
    double x, y;
    if (!coordinate(argv[3], &x) || !coordinate(argv[4], &y))
        return report("Window offsets must be finite nonnegative numbers");
    id position = attribute(axWindow, kAXPositionAttribute);
    id size = attribute(axWindow, kAXSizeAttribute);
    CGPoint origin;
    CGSize extent;
    if (!position || CFGetTypeID((__bridge CFTypeRef)position) != AXValueGetTypeID() ||
        !AXValueGetValue((__bridge AXValueRef)position, kAXValueCGPointType, &origin) ||
        !size || CFGetTypeID((__bridge CFTypeRef)size) != AXValueGetTypeID() ||
        !AXValueGetValue((__bridge AXValueRef)size, kAXValueCGSizeType, &extent))
        return report("Window bounds unavailable");
    if (x >= extent.width || y >= extent.height) return report("Point lies outside the selected window");
    CGPoint point = CGPointMake(origin.x + x, origin.y + y);
    CGDirectDisplayID display;
    uint32_t count = 0;
    if (CGGetDisplaysWithPoint(point, 1, &display, &count) != kCGErrorSuccess || count == 0)
        return report("Point lies outside connected displays");
    id system = CFBridgingRelease(AXUIElementCreateSystemWide());
    AXUIElementRef rawHit = NULL;
    if (AXUIElementCopyElementAtPosition((__bridge AXUIElementRef)system, point.x, point.y, &rawHit) != kAXErrorSuccess)
        return report("Point has no accessible target");
    id hit = CFBridgingRelease(rawHit);
    id hitWindow = attribute((__bridge AXUIElementRef)hit, kAXWindowAttribute);
    if (!CFEqual((__bridge CFTypeRef)hit, axWindow) &&
        (!hitWindow || !CFEqual((__bridge CFTypeRef)hitWindow, axWindow)))
        return report("Selected window is obscured at the requested point");
    id currentWindow = attribute(ax, kAXFocusedWindowAttribute);
    if (!currentWindow || !CFEqual((__bridge CFTypeRef)currentWindow, axWindow) ||
        NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != app.processIdentifier ||
        NSEvent.pressedMouseButtons != 0)
        return report("Focus changed or a mouse button is down");
    if (CGWarpMouseCursorPosition(point) != kCGErrorSuccess) return report("Pointer move failed");
    return 0;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool { return desktop(argc, argv); }
}
