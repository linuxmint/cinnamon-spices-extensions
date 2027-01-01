/* fzkbd: XQueryKeymap poller. Emits xinput-test-compatible key lines.
 * Bypasses XI2 event delivery entirely (which can go deaf mid-session). */
#include <X11/Xlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void) {
    Display *d = XOpenDisplay(NULL);
    if (!d) return 1;
    unsigned char cur[32], prev[32];
    memset(prev, 0, sizeof prev);
    memset(cur, 0, sizeof cur);
    for (;;) {
        XQueryKeymap(d, (char *)cur);
        for (int k = 0; k < 256; k++) {
            int b = k / 8, m = 1 << (k % 8);
            int c = cur[b] & m, p = prev[b] & m;
            if (c && !p) printf("key press   %d \n", k);
            else if (!c && p) printf("key release %d \n", k);
        }
        memcpy(prev, cur, sizeof cur);
        fflush(stdout);
        usleep(50000);
    }
    return 0;
}