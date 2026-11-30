#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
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
