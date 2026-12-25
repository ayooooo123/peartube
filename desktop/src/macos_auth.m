#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <QuartzCore/QuartzCore.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// Prompts the macOS owner with Touch ID, Apple Watch, or their macOS login password via
// LocalAuthentication.framework. Works on ad-hoc signed app bundles without requiring a
// provisioned keychain-access-groups entitlement.
// Returns: 0 on success, 1 if user/system cancelled, -1 on error/unavailable.
int pt_authenticate_device_owner(const char *reason_utf8, char *err_buf, size_t err_cap) {
    @autoreleasepool {
        LAContext *ctx = [[LAContext alloc] init];
        NSError *canErr = nil;
        LAPolicy policy = LAPolicyDeviceOwnerAuthentication;
        if (![ctx canEvaluatePolicy:policy error:&canErr]) {
            if (err_buf && err_cap > 0) {
                const char *msg = canErr.localizedDescription.UTF8String;
                if (!msg) msg = "Touch ID or macOS password authentication is unavailable.";
                strncpy(err_buf, msg, err_cap - 1);
                err_buf[err_cap - 1] = '\0';
            }
            return -1;
        }

        NSString *reason = (reason_utf8 && reason_utf8[0] != '\0')
            ? [NSString stringWithUTF8String:reason_utf8]
            : @"Unlock your PearTube vault";
        if (!reason) {
            reason = @"Unlock your PearTube vault";
        }

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block int result = -1;
        __block NSString *errMsg = nil;
        [ctx evaluatePolicy:policy localizedReason:reason reply:^(BOOL success, NSError * _Nullable error) {
            if (success) {
                result = 0;
            } else if (error && (error.code == LAErrorUserCancel || error.code == LAErrorSystemCancel || error.code == LAErrorAppCancel)) {
                result = 1;
                errMsg = error.localizedDescription ?: @"Touch ID or macOS password unlock was cancelled.";
            } else {
                result = -1;
                errMsg = error.localizedDescription ?: @"Authentication failed.";
            }
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

        if (result != 0 && err_buf && err_cap > 0) {
            const char *msg = errMsg.UTF8String;
            if (!msg) msg = "Authentication failed.";
            strncpy(err_buf, msg, err_cap - 1);
            err_buf[err_cap - 1] = '\0';
        }
        return result;
    }
}

static NSString *const kPearTubePipWindowId = @"com.peartube.app.pip";
static id g_bound_pip_main_resize_obs = nil;
static id g_bound_pip_self_resize_obs = nil;
static id g_bound_pip_main_active_obs = nil;
static id g_bound_pip_fullscreen_exit_obs = nil;
static uint64_t g_pip_config_gen = 0;
static BOOL g_pip_clamping = NO;

static void pt_find_windows(NSWindow **outMain, NSWindow **outPip) {
    NSWindow *mainWin = nil;
    NSWindow *pipWin = nil;
    CGFloat maxArea = 0;

    // Pass 1: find an already-tagged PiP window (works at any resized dimensions).
    for (NSWindow *w in [NSApp windows]) {
        if ([w.identifier isEqualToString:kPearTubePipWindowId]) {
            pipWin = w;
            break;
        }
    }

    // Pass 2: prefer an NSPanel (WindowKind::Floating) since PiP is the only panel in PearTube.
    if (!pipWin) {
        for (NSWindow *w in [NSApp windows]) {
            if (![w isKindOfClass:[NSPanel class]]) continue;
            NSRect f = w.frame;
            if (f.size.width < 200.0 || f.size.height < 110.0) continue;
            pipWin = w;
            [pipWin setIdentifier:kPearTubePipWindowId];
            break;
        }
    }

    // Pass 3: find the largest non-PiP visible/miniaturized window as mainWin.
    for (NSWindow *w in [NSApp windows]) {
        NSRect f = w.frame;
        if (f.size.width <= 0 || f.size.height <= 0) continue;
        if (!w.isVisible && !w.isMiniaturized) continue;
        if (w == pipWin) continue;
        CGFloat area = f.size.width * f.size.height;
        if (area > maxArea) {
            maxArea = area;
            mainWin = w;
        }
    }

    // Fallback if pipWin wasn't an NSPanel: look for a landscape secondary window (never a square helper).
    if (!pipWin) {
        CGFloat minArea = CGFLOAT_MAX;
        for (NSWindow *w in [NSApp windows]) {
            if (w == mainWin) continue;
            NSRect f = w.frame;
            if (f.size.width < 200.0 || f.size.height < 110.0) continue;
            if (f.size.width <= f.size.height * 1.25) continue;
            CGFloat area = f.size.width * f.size.height;
            if (area < minArea) {
                minArea = area;
                pipWin = w;
            }
        }
        if (pipWin) {
            [pipWin setIdentifier:kPearTubePipWindowId];
        }
    }

    if (outMain) *outMain = mainWin;
    if (outPip) *outPip = pipWin;
}

static NSRect pt_clamp_rect_in_parent(NSRect pipFrame, NSRect parentFrame) {
    const CGFloat padLeft = 14.0;
    const CGFloat padRight = 14.0;
    const CGFloat padTop = 42.0;
    const CGFloat padBottom = 14.0;

    CGFloat availW = MAX(200.0, parentFrame.size.width - padLeft - padRight);
    CGFloat availH = MAX(112.5, parentFrame.size.height - padTop - padBottom);
    CGFloat w = pipFrame.size.width;
    CGFloat h = pipFrame.size.height;
    if (w > availW || h > availH) {
        CGFloat scale = MIN(availW / MAX(w, 1.0), availH / MAX(h, 1.0));
        w = floor(w * scale);
        h = floor(h * scale);
    }

    CGFloat minX = parentFrame.origin.x + padLeft;
    CGFloat maxX = parentFrame.origin.x + parentFrame.size.width - w - padRight;
    if (maxX < minX) maxX = minX;

    CGFloat minY = parentFrame.origin.y + padBottom;
    CGFloat maxY = parentFrame.origin.y + parentFrame.size.height - h - padTop;
    if (maxY < minY) maxY = minY;

    CGFloat x = MIN(MAX(pipFrame.origin.x, minX), maxX);
    CGFloat y = MIN(MAX(pipFrame.origin.y, minY), maxY);
    return NSMakeRect(x, y, w, h);
}

static void pt_remove_bound_pip_observers(void) {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    if (g_bound_pip_main_resize_obs) {
        [nc removeObserver:g_bound_pip_main_resize_obs];
        g_bound_pip_main_resize_obs = nil;
    }
    if (g_bound_pip_self_resize_obs) {
        [nc removeObserver:g_bound_pip_self_resize_obs];
        g_bound_pip_self_resize_obs = nil;
    }
    if (g_bound_pip_main_active_obs) {
        [nc removeObserver:g_bound_pip_main_active_obs];
        g_bound_pip_main_active_obs = nil;
    }
    if (g_bound_pip_fullscreen_exit_obs) {
        [nc removeObserver:g_bound_pip_fullscreen_exit_obs];
        g_bound_pip_fullscreen_exit_obs = nil;
    }
}

static void pt_install_bound_pip_observers(NSWindow *mainWin, NSWindow *pipWin) {
    pt_remove_bound_pip_observers();
    if (!mainWin || !pipWin) return;
    __weak NSWindow *weakMain = mainWin;
    __weak NSWindow *weakPip = pipWin;
    void (^clampBlock)(NSNotification *) = ^(NSNotification * _Nonnull note) {
        (void)note;
        if (g_pip_clamping) return;
        NSWindow *m = weakMain;
        NSWindow *p = weakPip;
        if (!m || !p || p.parentWindow != m) return;
        NSRect clamped = pt_clamp_rect_in_parent(p.frame, m.frame);
        if (!NSEqualRects(clamped, p.frame)) {
            g_pip_clamping = YES;
            [p setFrame:clamped display:YES animate:NO];
            g_pip_clamping = NO;
        }
    };
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    g_bound_pip_main_resize_obs = [nc addObserverForName:NSWindowDidResizeNotification
                                                  object:mainWin
                                                   queue:[NSOperationQueue mainQueue]
                                              usingBlock:clampBlock];
    g_bound_pip_self_resize_obs = [nc addObserverForName:NSWindowDidResizeNotification
                                                  object:pipWin
                                                   queue:[NSOperationQueue mainQueue]
                                              usingBlock:clampBlock];
    g_bound_pip_main_active_obs = [nc addObserverForName:NSWindowDidBecomeMainNotification
                                                  object:mainWin
                                                   queue:[NSOperationQueue mainQueue]
                                              usingBlock:^(NSNotification * _Nonnull note) {
                                                  (void)note;
                                                  NSWindow *m = weakMain;
                                                  NSWindow *p = weakPip;
                                                  if (!m || !p || p.parentWindow != m) return;
                                                  [p orderWindow:NSWindowAbove relativeTo:m.windowNumber];
                                              }];
}

static void pt_style_pip_window(NSWindow *pipWin) {
    if (!pipWin) return;
    [pipWin setIdentifier:kPearTubePipWindowId];
    [pipWin setTabbingMode:NSWindowTabbingModeDisallowed];
    [pipWin setAcceptsMouseMovedEvents:YES];
    [pipWin setHidesOnDeactivate:NO];
    [pipWin setOpaque:NO];
    [pipWin setBackgroundColor:[NSColor clearColor]];
    [pipWin setHasShadow:YES];
    [pipWin setContentAspectRatio:NSMakeSize(16.0, 9.0)];
    if ([pipWin isKindOfClass:[NSPanel class]]) {
        [(NSPanel *)pipWin setBecomesKeyOnlyIfNeeded:YES];
    }
    if (pipWin.contentView) {
        pipWin.contentView.wantsLayer = YES;
        pipWin.contentView.layer.cornerRadius = 14.0;
        pipWin.contentView.layer.masksToBounds = YES;
    }
}

static void pt_attach_bound_pip_now(NSWindow *mainWin, NSWindow *pipWin, BOOL snapToBottomRight) {
    if (!mainWin || !pipWin) return;
    pt_style_pip_window(pipWin);
    if ([pipWin isKindOfClass:[NSPanel class]]) {
        [(NSPanel *)pipWin setFloatingPanel:NO];
    }
    [pipWin setLevel:NSNormalWindowLevel];
    [pipWin setCollectionBehavior:NSWindowCollectionBehaviorMoveToActiveSpace];

    NSRect desired = pipWin.frame;
    if (snapToBottomRight) {
        desired.origin.x = mainWin.frame.origin.x + mainWin.frame.size.width - desired.size.width - 24.0;
        desired.origin.y = mainWin.frame.origin.y + 24.0;
    }
    NSRect clamped = pt_clamp_rect_in_parent(desired, mainWin.frame);
    if (!NSEqualRects(clamped, pipWin.frame)) {
        [pipWin setFrame:clamped display:YES animate:NO];
    }
    if (pipWin.parentWindow != mainWin) {
        if (pipWin.parentWindow) {
            [pipWin.parentWindow removeChildWindow:pipWin];
        }
        [mainWin addChildWindow:pipWin ordered:NSWindowAbove];
    }
    [pipWin orderWindow:NSWindowAbove relativeTo:mainWin.windowNumber];
    [pipWin orderFront:nil];
    pt_install_bound_pip_observers(mainWin, pipWin);
}

// Configures the PiP window as either:
// - bound_to_app != 0: an AppKit child window at NSNormalWindowLevel strictly clamped inside
//   the main PearTube window (moves/hides/minimizes with PearTube, covered by other apps,
//   looks & feels identical to system PiP with 120fps native dragging).
//   When defer_for_fullscreen != 0 (or mainWin is in macOS fullscreen), keeps PiP visible via
//   FullScreenAuxiliary until fullscreen exit completes, then attaches inside mainWin's frame.
// - bound_to_app == 0: a free-floating system PiP window at NSFloatingWindowLevel across all
//   Spaces with ZERO corner snapping.
void pt_configure_pip_window(int bound_to_app, int defer_for_fullscreen) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            g_pip_config_gen += 1;
            uint64_t myGen = g_pip_config_gen;
            NSWindow *mainWin = nil;
            NSWindow *pipWin = nil;
            pt_find_windows(&mainWin, &pipWin);
            if (!pipWin) return;
            pt_style_pip_window(pipWin);
            if (bound_to_app && mainWin) {
                BOOL mainFullscreen = (mainWin.styleMask & NSWindowStyleMaskFullScreen) != 0;
                if (defer_for_fullscreen || mainFullscreen) {
                    // Main window is exiting fullscreen: keep PiP visible immediately as
                    // FullScreenAuxiliary and attach cleanly once fullscreen exit completes.
                    pt_remove_bound_pip_observers();
                    if (pipWin.parentWindow) {
                        [pipWin.parentWindow removeChildWindow:pipWin];
                    }
                    if ([pipWin isKindOfClass:[NSPanel class]]) {
                        [(NSPanel *)pipWin setFloatingPanel:YES];
                    }
                    [pipWin setLevel:NSFloatingWindowLevel];
                    [pipWin setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary];
                    [pipWin orderFront:nil];

                    dispatch_block_t finalizeAttach = ^{
                        @autoreleasepool {
                            if (g_pip_config_gen != myGen) return;
                            NSWindow *curMain = nil;
                            NSWindow *curPip = nil;
                            pt_find_windows(&curMain, &curPip);
                            if (!curMain || !curPip) return;
                            if ((curMain.styleMask & NSWindowStyleMaskFullScreen) != 0) return;
                            g_pip_config_gen += 1;
                            pt_attach_bound_pip_now(curMain, curPip, YES);
                        }
                    };
                    g_bound_pip_fullscreen_exit_obs = [[NSNotificationCenter defaultCenter]
                        addObserverForName:NSWindowDidExitFullScreenNotification
                                    object:mainWin
                                     queue:[NSOperationQueue mainQueue]
                                usingBlock:^(NSNotification * _Nonnull note) {
                                    (void)note;
                                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(40 * NSEC_PER_MSEC)),
                                                   dispatch_get_main_queue(), finalizeAttach);
                                }];
                    // Fallback for GPUI SimpleFullscreen (which exits without NSWindowDidExitFullScreenNotification).
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(750 * NSEC_PER_MSEC)),
                                   dispatch_get_main_queue(), finalizeAttach);
                    return;
                }
                pt_attach_bound_pip_now(mainWin, pipWin, NO);
            } else {
                pt_remove_bound_pip_observers();
                if (pipWin.parentWindow) {
                    [pipWin.parentWindow removeChildWindow:pipWin];
                }
                if ([pipWin isKindOfClass:[NSPanel class]]) {
                    [(NSPanel *)pipWin setFloatingPanel:YES];
                }
                [pipWin setLevel:NSFloatingWindowLevel];
                [pipWin setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary];
                [pipWin orderFront:nil];
            }
        }
    };
    if ([NSThread isMainThread]) work();
    else dispatch_async(dispatch_get_main_queue(), work);
}

// Physically binds the PiP NSWindow to the main PearTube NSWindow as an AppKit child window.
void pt_bind_pip_window_to_app(void) {
    pt_configure_pip_window(1, 0);
}

// Detaches any child PiP windows cleanly before closing or unbinding back to system floating PiP.
void pt_unbind_pip_windows(void) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            g_pip_config_gen += 1;
            pt_remove_bound_pip_observers();
            for (NSWindow *w in [NSApp windows]) {
                NSArray<NSWindow *> *children = [w.childWindows copy];
                for (NSWindow *child in children) {
                    [w removeChildWindow:child];
                    [child setLevel:NSFloatingWindowLevel];
                    [child setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary];
                }
            }
        }
    };
    if ([NSThread isMainThread]) work();
    else dispatch_async(dispatch_get_main_queue(), work);
}

// Butter-smooth 120fps native AppKit drag loop for the in-app bound mini-player:
// dispatched onto the next main-queue turn (after GPUI releases all RefCell borrows),
// then moves the child NSWindow directly in NSEventTrackingRunLoopMode with zero GPUI
// re-renders of the main PearTube window, strictly clamped inside the main window frame.
void pt_drag_bound_pip_window(void) {
    NSPoint startMouse = [NSEvent mouseLocation];
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (([NSEvent pressedMouseButtons] & 1) == 0) return;
            NSWindow *mainWin = nil;
            NSWindow *pipWin = nil;
            pt_find_windows(&mainWin, &pipWin);
            if (!pipWin || !mainWin) return;

            NSRect startFrame = pipWin.frame;
            BOOL moved = NO;

            while (([NSEvent pressedMouseButtons] & 1) != 0) {
                NSEvent *ev = [NSApp nextEventMatchingMask:(NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp)
                                                 untilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]
                                                    inMode:NSEventTrackingRunLoopMode
                                                   dequeue:YES];
                if (ev && ev.type == NSEventTypeLeftMouseUp) {
                    break;
                }
                if (!ev) continue;
                NSPoint curMouse = [NSEvent mouseLocation];
                CGFloat dx = curMouse.x - startMouse.x;
                CGFloat dy = curMouse.y - startMouse.y;
                if (!moved && hypot(dx, dy) < 2.5) {
                    continue;
                }
                moved = YES;
                NSRect desired = NSMakeRect(startFrame.origin.x + dx, startFrame.origin.y + dy,
                                            startFrame.size.width, startFrame.size.height);
                NSRect clamped = pt_clamp_rect_in_parent(desired, mainWin.frame);
                [pipWin setFrameOrigin:clamped.origin];
            }
        }
    });
}

static BOOL pt_layer_has_video_display(CALayer *layer) {
    if (!layer) return NO;
    NSString *cls = NSStringFromClass([layer class]);
    if ([cls containsString:@"AVSampleBufferDisplayLayer"]) return YES;
    for (CALayer *sub in layer.sublayers) {
        if (pt_layer_has_video_display(sub)) return YES;
    }
    return NO;
}

static NSView *pt_find_video_subview(NSWindow *win) {
    if (!win || !win.contentView) return nil;
    NSArray<NSView *> *subs = win.contentView.subviews;
    for (NSView *v in subs) {
        if (pt_layer_has_video_display(v.layer)) return v;
    }
    // Fallback: AppleWindowSlot inserts the video host view below GPUI's single content view.
    if (subs.count >= 2) {
        return subs.firstObject;
    }
    return nil;
}

// Moves the live AppleWindowSlot NSView (AVSampleBufferDisplayLayer + subtitle layer) between
// the main PearTube window and the PiP window so entering/exiting PiP never reloads the stream.
void pt_reparent_video_view(int to_pip) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            NSWindow *mainWin = nil;
            NSWindow *pipWin = nil;
            pt_find_windows(&mainWin, &pipWin);
            if (!mainWin || !pipWin) return;
            NSWindow *srcWin = to_pip ? mainWin : pipWin;
            NSWindow *dstWin = to_pip ? pipWin : mainWin;
            NSView *videoView = pt_find_video_subview(srcWin);
            if (!videoView || !dstWin.contentView) return;
            if (videoView.superview == dstWin.contentView) return;
            NSView *dstTop = dstWin.contentView.subviews.lastObject;
            [videoView removeFromSuperviewWithoutNeedingDisplay];
            videoView.frame = dstWin.contentView.bounds;
            videoView.wantsLayer = YES;
            videoView.layer.cornerRadius = to_pip ? 14.0 : 0.0;
            videoView.layer.masksToBounds = (to_pip != 0);
            if (dstTop) {
                [dstWin.contentView addSubview:videoView positioned:NSWindowBelow relativeTo:dstTop];
            } else {
                [dstWin.contentView addSubview:videoView];
            }
            [dstWin setOpaque:NO];
            [dstWin setBackgroundColor:[NSColor clearColor]];
            if (to_pip) {
                pt_style_pip_window(pipWin);
            }
        }
    };
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
}

// Positions the live AVSampleBufferDisplayLayer NSView either ABOVE GPUI's view inside the main
// PearTube window (true in-app video mini-player, zero second OS window!) or BELOW GPUI's view
// (full-screen video mode where HUD controls draw over the video).
void pt_set_video_view_in_app_mini(int active, double corner_radius, int hidden) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            NSWindow *mainWin = nil;
            CGFloat maxArea = 0;
            for (NSWindow *w in [NSApp windows]) {
                NSRect f = w.frame;
                if (f.size.width > 520.0 && f.size.height > 360.0) {
                    CGFloat area = f.size.width * f.size.height;
                    if (area > maxArea) {
                        maxArea = area;
                        mainWin = w;
                    }
                }
            }
            if (!mainWin || !mainWin.contentView) return;
            NSView *videoView = pt_find_video_subview(mainWin);
            if (!videoView) return;
            NSArray<NSView *> *subs = mainWin.contentView.subviews;
            NSView *gpuiView = nil;
            for (NSView *v in subs) {
                if (v != videoView) {
                    gpuiView = v;
                    break;
                }
            }
            if (active) {
                videoView.wantsLayer = YES;
                videoView.layer.cornerRadius = (CGFloat)corner_radius;
                videoView.layer.masksToBounds = (corner_radius > 0.0);
                videoView.hidden = (hidden != 0);
                if (gpuiView && subs.lastObject != videoView) {
                    [videoView removeFromSuperviewWithoutNeedingDisplay];
                    [mainWin.contentView addSubview:videoView positioned:NSWindowAbove relativeTo:gpuiView];
                }
            } else {
                videoView.hidden = NO;
                if (videoView.layer) {
                    videoView.layer.cornerRadius = 0.0;
                    videoView.layer.masksToBounds = NO;
                }
                if (gpuiView && subs.firstObject != videoView) {
                    [videoView removeFromSuperviewWithoutNeedingDisplay];
                    [mainWin.contentView addSubview:videoView positioned:NSWindowBelow relativeTo:gpuiView];
                }
            }
        }
    };
    if ([NSThread isMainThread]) work();
    else dispatch_async(dispatch_get_main_queue(), work);
}

// Downscales an encoded image (JPEG/PNG/WebP/etc.) via Apple's ImageIO hardware subsampler
// so oversized posters/backdrops are never decoded at full native resolution into CPU/GPU RAM.
// Returns:
//   1  -> wrote resized encoded bytes into *out_bytes / *out_len (caller frees with pt_free_bytes)
//   0  -> image is already within max_px (caller should reuse input bytes directly)
//  -1  -> could not inspect or resize (caller falls back to input bytes)
int pt_downscale_image_bytes(
    const uint8_t *in_bytes,
    size_t in_len,
    uint32_t max_px,
    int preserve_alpha,
    uint8_t **out_bytes,
    size_t *out_len
) {
    if (!in_bytes || in_len == 0 || max_px == 0 || !out_bytes || !out_len) {
        return -1;
    }
    *out_bytes = NULL;
    *out_len = 0;

    @autoreleasepool {
        CFDataRef data = CFDataCreateWithBytesNoCopy(
            kCFAllocatorDefault,
            in_bytes,
            (CFIndex)in_len,
            kCFAllocatorNull
        );
        if (!data) return -1;

        NSDictionary *srcOpts = @{
            (id)kCGImageSourceShouldCache: @NO,
            (id)kCGImageSourceShouldCacheImmediately: @NO,
        };
        CGImageSourceRef src = CGImageSourceCreateWithData(data, (__bridge CFDictionaryRef)srcOpts);
        CFRelease(data);
        if (!src) return -1;

        CFDictionaryRef props = CGImageSourceCopyPropertiesAtIndex(src, 0, (__bridge CFDictionaryRef)srcOpts);
        if (props) {
            NSNumber *pw = [(__bridge NSDictionary *)props objectForKey:(id)kCGImagePropertyPixelWidth];
            NSNumber *ph = [(__bridge NSDictionary *)props objectForKey:(id)kCGImagePropertyPixelHeight];
            uint32_t w = pw ? pw.unsignedIntValue : 0;
            uint32_t h = ph ? ph.unsignedIntValue : 0;
            CFRelease(props);
            if (w > 0 && h > 0 && w <= max_px && h <= max_px) {
                CFRelease(src);
                return 0;
            }
        }

        NSDictionary *thumbOpts = @{
            (id)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
            (id)kCGImageSourceThumbnailMaxPixelSize: @(max_px),
            (id)kCGImageSourceCreateThumbnailWithTransform: @YES,
            (id)kCGImageSourceShouldCache: @NO,
            (id)kCGImageSourceShouldCacheImmediately: @NO,
        };
        CGImageRef thumb = CGImageSourceCreateThumbnailAtIndex(src, 0, (__bridge CFDictionaryRef)thumbOpts);
        CFRelease(src);
        if (!thumb) return -1;

        NSMutableData *encoded = [NSMutableData data];
        CFStringRef uti = preserve_alpha ? CFSTR("public.png") : CFSTR("public.jpeg");
        CGImageDestinationRef dst = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)encoded, uti, 1, NULL);
        if (!dst) {
            CGImageRelease(thumb);
            return -1;
        }
        NSDictionary *dstOpts = preserve_alpha
            ? @{}
            : @{ (id)kCGImageDestinationLossyCompressionQuality: @(0.82) };
        CGImageDestinationAddImage(dst, thumb, (__bridge CFDictionaryRef)dstOpts);
        BOOL ok = CGImageDestinationFinalize(dst);
        CFRelease(dst);
        CGImageRelease(thumb);
        if (!ok || encoded.length == 0) {
            return -1;
        }

        uint8_t *copy = (uint8_t *)malloc(encoded.length);
        if (!copy) return -1;
        memcpy(copy, encoded.bytes, encoded.length);
        *out_bytes = copy;
        *out_len = (size_t)encoded.length;
        return 1;
    }
}

void pt_free_bytes(uint8_t *ptr) {
    free(ptr);
}

// Preserves macOS's default triple-buffered CAMetalLayer (maximumDrawableCount = 3)
// so 60–120 Hz ProMotion scrolling never stalls waiting on a single back-buffer drawable.
void pt_configure_main_window_metal_memory(void) {
}

// Returns 1 if the main PearTube window is minimized, hidden, or completely occluded by other windows;
// returns 0 when at least part of the main window is still visible on screen.
int pt_is_main_window_occluded(void) {
    __block int occluded = 0;
    dispatch_block_t work = ^{
        @autoreleasepool {
            NSWindow *mainWin = nil;
            NSWindow *pipWin = nil;
            pt_find_windows(&mainWin, &pipWin);
            if (!mainWin) {
                occluded = 1;
                return;
            }
            BOOL visible = mainWin.isVisible
                && !mainWin.isMiniaturized
                && ((mainWin.occlusionState & NSWindowOcclusionStateVisible) != 0);
            occluded = visible ? 0 : 1;
        }
    };
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
    return occluded;
}

static NSURLSession *pt_shared_art_session(void) {
    static NSURLSession *session = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
        // Disable NSURLCache so raw full-resolution JPEGs never accumulate in RAM;
        // PearTube keeps its own compact downscaled disk cache instead.
        cfg.URLCache = nil;
        cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
        cfg.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyNever;
        cfg.HTTPShouldSetCookies = NO;
        cfg.HTTPMaximumConnectionsPerHost = 8;
        cfg.timeoutIntervalForRequest = 8.0;
        cfg.timeoutIntervalForResource = 12.0;
        cfg.HTTPAdditionalHeaders = @{
            @"Accept": @"image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
            @"User-Agent": @"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        };
        session = [NSURLSession sessionWithConfiguration:cfg];
    });
    return session;
}

// Fetches image bytes over Apple's persistent HTTP/2+HTTP/3 multiplexed NSURLSession (zero subprocess
// forks, pooled TLS connections, OS DNS cache). Returns 0 on success and allocates *out_bytes
// (caller frees via pt_free_bytes). Returns >0 HTTP status on non-2xx, or -1 on transport/limit error.
int pt_http_get_image_bytes(
    const char *url_utf8,
    size_t max_bytes,
    double timeout_secs,
    uint8_t **out_bytes,
    size_t *out_len
) {
    if (!url_utf8 || url_utf8[0] == '\0' || !out_bytes || !out_len || max_bytes == 0) {
        return -1;
    }
    *out_bytes = NULL;
    *out_len = 0;

    @autoreleasepool {
        NSString *urlStr = [NSString stringWithUTF8String:url_utf8];
        if (!urlStr) return -1;
        NSURL *url = [NSURL URLWithString:urlStr];
        if (!url) return -1;

        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url
                                                           cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                       timeoutInterval:(timeout_secs > 0.0 ? timeout_secs : 8.0)];
        req.HTTPMethod = @"GET";

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block int rc = -1;
        __block uint8_t *buf = NULL;
        __block size_t len = 0;

        NSURLSessionDataTask *task = [pt_shared_art_session()
            dataTaskWithRequest:req
              completionHandler:^(NSData * _Nullable data, NSURLResponse * _Nullable response, NSError * _Nullable error) {
                  @autoreleasepool {
                      if (!error && [response isKindOfClass:[NSHTTPURLResponse class]]) {
                          NSInteger status = ((NSHTTPURLResponse *)response).statusCode;
                          if (status >= 200 && status < 300 && data && data.length > 0 && data.length <= max_bytes) {
                              uint8_t *copy = (uint8_t *)malloc(data.length);
                              if (copy) {
                                  memcpy(copy, data.bytes, data.length);
                                  buf = copy;
                                  len = (size_t)data.length;
                                  rc = 0;
                              }
                          } else if (status >= 400) {
                              rc = (int)status;
                          }
                      }
                      dispatch_semaphore_signal(sem);
                  }
              }];
        [task resume];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

        if (rc == 0 && buf && len > 0) {
            *out_bytes = buf;
            *out_len = len;
            return 0;
        }
        if (buf) free(buf);
        return rc;
    }
}

// The question of mac_guard.rs, in a process that shows nothing else. Returns 1 for "I only use it on this Mac".
// Return, Space and Enter press the highlighted button, which is Quit at first. The arrow keys and Tab move the
// highlight, so the keys of a remote are enough. Escape, Cmd-Q and Cmd-W quit.
int pt_ask_which_mac(const char *title, const char *body) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @(title);
        alert.informativeText = @(body);
        NSButton *quit = [alert addButtonWithTitle:@"Quit"];
        NSButton *goOn = [alert addButtonWithTitle:@"I only use it on this Mac"];
        __block BOOL onQuit = YES;
        void (^highlight)(void) = ^{
            quit.keyEquivalent = onQuit ? @"\r" : @"";
            goOn.keyEquivalent = onQuit ? @"" : @"\r";
            [alert.window makeFirstResponder:onQuit ? quit : goOn];
        };
        // AppKit clears the Return key and the focus of both buttons when the alert opens.
        [NSRunLoop.mainRunLoop performInModes:@[NSModalPanelRunLoopMode] block:highlight];
        [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event) {
            NSString *key = event.charactersIgnoringModifiers.lowercaseString;
            BOOL command = (event.modifierFlags & NSEventModifierFlagCommand) != 0;
            switch (event.keyCode) {
                case 123: case 124: case 125: case 126: case 48: // arrows, Tab
                    onQuit = !onQuit;
                    highlight();
                    return nil;
                case 36: case 49: case 76: // Return, Space, Enter; not one that is still held down from before
                    if (!event.isARepeat) [(onQuit ? quit : goOn) performClick:nil];
                    return nil;
                case 53: // Escape
                    [quit performClick:nil];
                    return nil;
            }
            if (command && ([key isEqualToString:@"q"] || [key isEqualToString:@"w"])) {
                [quit performClick:nil];
                return nil;
            }
            return event;
        }];
        // Without the app that asked, an answer would do nothing.
        pid_t app = getppid();
        NSTimer *timer = [NSTimer timerWithTimeInterval:1 repeats:YES block:^(NSTimer *t) {
            if (getppid() != app) exit(0);
        }];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
        alert.window.level = NSModalPanelWindowLevel;
        [NSApp activateIgnoringOtherApps:YES];
        return [alert runModal] == NSAlertSecondButtonReturn ? 1 : 0;
    }
}
