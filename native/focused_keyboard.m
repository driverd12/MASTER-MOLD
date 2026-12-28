#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>

// Private desktop.act subprocess. Read only a bounded request from stdin.
static int failure(const char *reason) { fprintf(stderr, "%s\n", reason); return 1; }

static BOOL isTarget(NSRunningApplication *app, NSString *target) {
    NSString *name = app.localizedName;
    NSString *fileName = app.bundleURL.lastPathComponent.stringByDeletingPathExtension;
    return app && ([app.bundleIdentifier isEqualToString:target] ||
                   (name && [name caseInsensitiveCompare:target] == NSOrderedSame) ||
                   [app.bundleURL.path isEqualToString:target] ||
                   (fileName && [fileName caseInsensitiveCompare:target] == NSOrderedSame));
}

static BOOL isInFront(NSRunningApplication *app) {
    return !app.terminated && NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == app.processIdentifier;
}

static NSDictionary *layoutKeyMap(void) {
    id input = CFBridgingRelease(TISCopyCurrentKeyboardLayoutInputSource());
    if (!input) return @{};
    CFDataRef data = TISGetInputSourceProperty((__bridge TISInputSourceRef)input, kTISPropertyUnicodeKeyLayoutData);
    if (!data) return @{};
    const UCKeyboardLayout *layout = (const UCKeyboardLayout *)CFDataGetBytePtr(data);
    const UInt32 modifiers[] = {0, shiftKey, optionKey, shiftKey | optionKey};
    NSMutableDictionary *map = [NSMutableDictionary dictionary];
    for (size_t m = 0; m < 4; ++m) {
        const CGEventFlags flags = ((modifiers[m] & shiftKey) ? kCGEventFlagMaskShift : 0) |
                                   ((modifiers[m] & optionKey) ? kCGEventFlagMaskAlternate : 0);
        for (UInt16 code = 0; code < 128; ++code) {
            UInt32 dead = 0;
            UniChar chars[8];
            UniCharCount length = 0;
            if (UCKeyTranslate(layout, code, kUCKeyActionDown, modifiers[m] >> 8, LMGetKbdType(),
                kUCKeyTranslateNoDeadKeysMask, &dead, 8, &length, chars) != noErr || !length) continue;
            NSString *key = [NSString stringWithCharacters:chars length:length];
            if (!map[key]) map[key] = @[@(code), @(flags)];
        }
    }
    return map;
}

static NSInteger frontWindowNumber(NSRunningApplication *app) {
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *window in windows) {
        if ([window[(__bridge NSString *)kCGWindowOwnerPID] intValue] == app.processIdentifier &&
            [window[(__bridge NSString *)kCGWindowLayer] intValue] == 0)
            return [window[(__bridge NSString *)kCGWindowNumber] integerValue];
    }
    return 0;
}

static BOOL postPair(NSRunningApplication *app, NSInteger window, CGKeyCode code, NSString *text, CGEventFlags flags) {
    NSEvent *events[2];
    for (NSUInteger i = 0; i < 2; ++i) {
        events[i] = [NSEvent keyEventWithType:(i == 0 ? NSEventTypeKeyDown : NSEventTypeKeyUp)
                                    location:NSZeroPoint modifierFlags:(NSEventModifierFlags)flags
                                   timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window
                                     context:nil characters:text ?: @"" charactersIgnoringModifiers:text ?: @""
                                   isARepeat:NO keyCode:code];
        if (!events[i].CGEvent) return false;
    }
    // Both events address the original PID and window, even if another app
    // acquires focus immediately after this last check.
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, false);
    if (!isInFront(app)) return false;
    CGEventPostToPid(app.processIdentifier, events[0].CGEvent);
    [NSThread sleepForTimeInterval:0.002];
    CGEventPostToPid(app.processIdentifier, events[1].CGEvent);
    [NSThread sleepForTimeInterval:0.002];
    return true;
}

static BOOL insertSelectedText(NSRunningApplication *app, NSString *text) {
    id owner = CFBridgingRelease(AXUIElementCreateApplication(app.processIdentifier));
    CFTypeRef raw = NULL;
    if (AXUIElementCopyAttributeValue((__bridge AXUIElementRef)owner, kAXFocusedUIElementAttribute, &raw) != kAXErrorSuccess)
        return false;
    id field = CFBridgingRelease(raw);
    AXUIElementRef element = (__bridge AXUIElementRef)field;
    pid_t fieldPID = 0;
    Boolean settable = false;
    if (AXUIElementGetPid(element, &fieldPID) != kAXErrorSuccess || fieldPID != app.processIdentifier ||
        AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute, &settable) != kAXErrorSuccess ||
        !settable || !isInFront(app)) return false;
    return AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute, (__bridge CFStringRef)text) == kAXErrorSuccess;
}

int main(void) {
    @autoreleasepool {
        NSMutableData *data = [NSMutableData data];
        while (data.length <= 262144) {
            NSData *chunk = [NSFileHandle.fileHandleWithStandardInput readDataOfLength:16384];
            if (!chunk.length) break;
            [data appendData:chunk];
        }
        if (data.length > 262144) return failure("keyboard input exceeds the local request limit");
        NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![request isKindOfClass:NSDictionary.class]) return failure("invalid keyboard request");
        NSString *target = request[@"target"], *text = request[@"text"];
        if (![target isKindOfClass:NSString.class] || !target.length ||
            ![text isKindOfClass:NSString.class] || text.length > 20000) return failure("invalid keyboard input");
        if (!AXIsProcessTrusted() || !CGPreflightPostEventAccess()) return failure("Accessibility permission unavailable");
        NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
        if ([request[@"wait_for_target"] isEqual:@YES]) {
            const NSTimeInterval deadline = NSProcessInfo.processInfo.systemUptime + 1.0;
            while (!isTarget(app, target) && NSProcessInfo.processInfo.systemUptime < deadline) {
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
                app = NSWorkspace.sharedWorkspace.frontmostApplication;
            }
        }
        if (!isTarget(app, target)) return 3; // No input was dispatched.
        NSInteger window = frontWindowNumber(app);
        if (!window) return failure("Selected application has no visible window");
        NSDictionary *flagMap = @{@"command":@(kCGEventFlagMaskCommand), @"control":@(kCGEventFlagMaskControl),
                                  @"option":@(kCGEventFlagMaskAlternate), @"shift":@(kCGEventFlagMaskShift)};
        CGEventFlags flags = 0;
        for (NSString *name in request[@"modifiers"]) {
            if (!flagMap[name]) return failure("unknown keyboard modifier");
            flags |= [flagMap[name] unsignedLongLongValue];
        }
        NSNumber *code = request[@"key_code"];
        if (code) {
            if (![code isKindOfClass:NSNumber.class] || code.integerValue < 0 || code.integerValue >= 128)
                return failure("invalid virtual key");
            return postPair(app, window, code.unsignedShortValue, nil, flags) ? 0 : failure("target lost focus or event unavailable");
        }
        NSDictionary *map = layoutKeyMap();
        // The active layout cannot generate every Unicode character. Check the
        // whole string before typing so an unsupported field gets no prefix.
        for (NSUInteger i = 0; i < text.length;) {
            NSRange span = [text rangeOfComposedCharacterSequenceAtIndex:i];
            if (!map[[text substringWithRange:span]]) {
                if (flags) return failure("shortcut unavailable on the current keyboard layout");
                return insertSelectedText(app, text) ? 0 : failure("Target field cannot accept Unicode text insertion");
            }
            i = NSMaxRange(span);
        }
        for (NSUInteger i = 0; i < text.length;) {
            NSRange span = [text rangeOfComposedCharacterSequenceAtIndex:i];
            NSString *unit = [text substringWithRange:span];
            NSArray *entry = map[unit];
            if (!postPair(app, window, [entry.firstObject unsignedShortValue], unit,
                          flags | [entry.lastObject unsignedLongLongValue]))
                return failure("target lost focus or event unavailable; inspect any partial input");
            i = NSMaxRange(span);
        }
        return 0;
    }
}
