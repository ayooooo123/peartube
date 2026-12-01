#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <QuartzCore/QuartzCore.h>
#include <string.h>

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

// Physically binds any PiP NSWindow to the main PearTube NSWindow as an AppKit child window
// at NSNormalWindowLevel so that:
// - Minimizing, hiding, or closing PearTube minimizes/hides/closes the PiP with it.
// - Switching to another app covers both PearTube and the bound PiP (disables system PiP).
// - Moving PearTube drags the bound PiP smoothly in lockstep with the main window.
void pt_bind_pip_window_to_app(void) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            NSWindow *parentWin = nil;
            CGFloat maxArea = 0;
            NSMutableArray<NSWindow *> *pipWins = [NSMutableArray array];
            for (NSWindow *w in [NSApp windows]) {
                NSRect f = w.frame;
                if (f.size.width <= 0 || f.size.height <= 0) continue;
                if (f.size.width >= 200.0 && f.size.width <= 520.0 &&
                    f.size.height >= 120.0 && f.size.height <= 360.0) {
                    [pipWins addObject:w];
                } else if (w.isVisible || w.isMiniaturized) {
                    CGFloat area = f.size.width * f.size.height;
                    if (area > maxArea) {
                        maxArea = area;
                        parentWin = w;
                    }
                }
            }
            if (!parentWin) return;
            for (NSWindow *pipWin in pipWins) {
                if (pipWin == parentWin) continue;
                [pipWin setLevel:NSNormalWindowLevel];
                [pipWin setHidesOnDeactivate:NO];
                [pipWin setCollectionBehavior:NSWindowCollectionBehaviorMoveToActiveSpace];
                if (pipWin.parentWindow != parentWin) {
                    if (pipWin.parentWindow) {
                        [pipWin.parentWindow removeChildWindow:pipWin];
                    }
                    [parentWin addChildWindow:pipWin ordered:NSWindowAbove];
                }
            }
        }
    };
    dispatch_async(dispatch_get_main_queue(), work);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(80 * NSEC_PER_MSEC)),
                   dispatch_get_main_queue(), work);
}

// Detaches any child PiP windows cleanly before closing or unbinding back to system floating PiP.
void pt_unbind_pip_windows(void) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            for (NSWindow *w in [NSApp windows]) {
                NSArray<NSWindow *> *children = [w.childWindows copy];
                for (NSWindow *child in children) {
                    [w removeChildWindow:child];
                    [child setLevel:NSFloatingWindowLevel];
                }
            }
        }
    };
    if ([NSThread isMainThread]) work();
    else dispatch_async(dispatch_get_main_queue(), work);
}

// Smoothly snaps the active PiP window to the nearest of the 4 corners of either the main
// PearTube window (when bound_to_app != 0) or the active screen's visible frame (when floating).
void pt_snap_pip_window_to_corner(int bound_to_app) {
    dispatch_block_t work = ^{
        @autoreleasepool {
            NSWindow *parentWin = nil;
            NSWindow *pipWin = nil;
            CGFloat maxArea = 0;
            for (NSWindow *w in [NSApp windows]) {
                if (!w.isVisible) continue;
                NSRect f = w.frame;
                if (f.size.width <= 0 || f.size.height <= 0) continue;
                if (f.size.width <= 520 && f.size.height <= 360) {
                    pipWin = w;
                } else {
                    CGFloat area = f.size.width * f.size.height;
                    if (area > maxArea) {
                        maxArea = area;
                        parentWin = w;
                    }
                }
            }
            if (!pipWin) return;
            NSRect pf = pipWin.frame;
            NSRect bounds;
            CGFloat padLeft, padRight, padTop, padBottom;
            if (bound_to_app && parentWin) {
                bounds = parentWin.frame;
                padLeft = 76.0;
                padRight = 20.0;
                padTop = 64.0;
                padBottom = 20.0;
            } else {
                NSScreen *scr = pipWin.screen ?: [NSScreen mainScreen];
                bounds = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
                padLeft = 24.0;
                padRight = 24.0;
                padTop = 24.0;
                padBottom = 24.0;
            }
            CGFloat minX = bounds.origin.x + padLeft;
            CGFloat maxX = bounds.origin.x + bounds.size.width - pf.size.width - padRight;
            if (maxX < minX) maxX = minX;
            CGFloat minY = bounds.origin.y + padBottom;
            CGFloat maxY = bounds.origin.y + bounds.size.height - pf.size.height - padTop;
            if (maxY < minY) maxY = minY;

            CGFloat midX = bounds.origin.x + bounds.size.width * 0.5;
            CGFloat midY = bounds.origin.y + bounds.size.height * 0.5;
            CGFloat pipCenterX = pf.origin.x + pf.size.width * 0.5;
            CGFloat pipCenterY = pf.origin.y + pf.size.height * 0.5;

            CGFloat targetX = (pipCenterX < midX) ? minX : maxX;
            CGFloat targetY = (pipCenterY < midY) ? minY : maxY;
            NSRect target = NSMakeRect(targetX, targetY, pf.size.width, pf.size.height);
            [pipWin setFrame:target display:YES animate:YES];
        }
    };
    dispatch_async(dispatch_get_main_queue(), work);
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
            CGFloat maxArea = 0;
            for (NSWindow *w in [NSApp windows]) {
                NSRect f = w.frame;
                if (f.size.width <= 0 || f.size.height <= 0) continue;
                if (f.size.width >= 200.0 && f.size.width <= 520.0 &&
                    f.size.height >= 120.0 && f.size.height <= 360.0) {
                    pipWin = w;
                } else {
                    CGFloat area = f.size.width * f.size.height;
                    if (area > maxArea) {
                        maxArea = area;
                        mainWin = w;
                    }
                }
            }
            if (!mainWin || !pipWin) return;
            NSWindow *srcWin = to_pip ? mainWin : pipWin;
            NSWindow *dstWin = to_pip ? pipWin : mainWin;
            NSView *videoView = pt_find_video_subview(srcWin);
            if (!videoView || !dstWin.contentView) return;
            if (videoView.superview == dstWin.contentView) return;
            NSView *dstTop = dstWin.contentView.subviews.lastObject;
            [videoView removeFromSuperviewWithoutNeedingDisplay];
            videoView.frame = dstWin.contentView.bounds;
            if (dstTop) {
                [dstWin.contentView addSubview:videoView positioned:NSWindowBelow relativeTo:dstTop];
            } else {
                [dstWin.contentView addSubview:videoView];
            }
            [dstWin setOpaque:NO];
            [dstWin setBackgroundColor:[NSColor clearColor]];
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
