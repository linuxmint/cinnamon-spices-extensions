'use strict';

const MAX_SPLASHES = 220;

/**
 * Spring renderer: angled translucent rain streaks with subtle splash droplets
 * on visible window top edges and monitor bottom edges.
 */
class SpringRenderer {
    constructor(width, height, options) {
        this.width = Math.max(1, width);
        this.height = Math.max(1, height);
        this.options = Object.assign({
            opacity: 0.5,
            density: 0.45,
            windowInteraction: true
        }, options);

        this.drops = [];
        this.splashes = [];
        this.slantRatio = 0.18; // gentle wind angle

        this._syncDropCount();
    }

    _targetCount() {
        const areaFactor = Math.min(2.0, Math.max(0.5, Math.sqrt((this.width * this.height) / (1920 * 1080))));
        return Math.min(320, Math.round((55 + this.options.density * 190) * areaFactor));
    }

    _createDrop(randomY) {
        const speedY = 460 + Math.random() * 280;
        const length = 11 + Math.random() * 14;
        return {
            x: Math.random() * (this.width + 180) - 90,
            y: randomY ? Math.random() * this.height : -length - Math.random() * 80,
            speedY,
            speedX: speedY * this.slantRatio,
            length,
            lineWidth: 0.7 + Math.random() * 0.65,
            alpha: 0.35 + Math.random() * 0.45,
            passThrough: Math.random() < 0.4
        };
    }

    _syncDropCount() {
        const target = this._targetCount();
        while (this.drops.length < target) {
            this.drops.push(this._createDrop(true));
        }
        if (this.drops.length > target) {
            this.drops.length = target;
        }
    }

    _spawnSplash(x, y, windowId) {
        const count = 2 + Math.floor(Math.random() * 2);
        for (let i = 0; i < count && this.splashes.length < MAX_SPLASHES; i++) {
            this.splashes.push({
                x,
                y,
                vx: (Math.random() - 0.5) * 65,
                vy: -28 - Math.random() * 48,
                radius: 0.9 + Math.random() * 1.1,
                life: 0.18 + Math.random() * 0.18,
                maxLife: 0.36,
                windowId: windowId === undefined ? null : windowId
            });
        }
    }

    _findBottomY(x, bottomBounds) {
        for (let i = 0; i < bottomBounds.length; i++) {
            const b = bottomBounds[i];
            if (x >= b.x && x < b.x2) {
                return b.y;
            }
        }
        return this.height;
    }

    resize(width, height) {
        const nextW = Math.max(1, width);
        const nextH = Math.max(1, height);
        if (nextW === this.width && nextH === this.height) {
            return;
        }
        const scaleX = nextW / this.width;
        const scaleY = nextH / this.height;
        this.width = nextW;
        this.height = nextH;

        for (let i = 0; i < this.drops.length; i++) {
            this.drops[i].x *= scaleX;
            this.drops[i].y *= scaleY;
        }
        this.splashes = [];
        this._syncDropCount();
    }

    updateOptions(options) {
        Object.assign(this.options, options);
        this._syncDropCount();
    }

    onWindowChanged(windowId, _reason, _oldRect, _newRect) {
        for (let i = this.splashes.length - 1; i >= 0; i--) {
            if (this.splashes[i].windowId === windowId) {
                this.splashes.splice(i, 1);
            }
        }
    }

    onWorkspaceChanged() {
        this.splashes = [];
    }

    update(dt, windowSurfaces, bottomBounds) {
        const surfaces = this.options.windowInteraction ? (windowSurfaces || []) : [];
        const bounds = (bottomBounds && bottomBounds.length > 0)
            ? bottomBounds
            : [{ x: 0, x2: this.width, y: this.height }];

        for (let i = 0; i < this.drops.length; i++) {
            const d = this.drops[i];
            const prevY = d.y;
            d.x += d.speedX * dt;
            d.y += d.speedY * dt;

            let hit = false;

            // Window top edge collision (top-to-bottom ordered visible segments)
            if (!d.passThrough && surfaces.length > 0) {
                for (let s = 0; s < surfaces.length; s++) {
                    const surf = surfaces[s];
                    if (d.x >= surf.x && d.x <= surf.x2 && prevY <= surf.y && d.y >= surf.y) {
                        this._spawnSplash(d.x, surf.y, surf.id);
                        this.drops[i] = this._createDrop(false);
                        hit = true;
                        break;
                    }
                }
            }

            if (hit) {
                continue;
            }

            // Monitor bottom edge collision
            const bottomY = this._findBottomY(d.x, bounds);
            if (d.y >= bottomY) {
                this._spawnSplash(d.x, bottomY - 1, null);
                this.drops[i] = this._createDrop(false);
                continue;
            }

            if (d.x > this.width + 100) {
                d.x -= this.width + 180;
            }
        }

        // Update splash droplets
        for (let i = this.splashes.length - 1; i >= 0; i--) {
            const p = this.splashes[i];
            p.vy += 260 * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.life -= dt;
            if (p.life <= 0) {
                this.splashes.splice(i, 1);
            }
        }
    }

    draw(cr) {
        const baseOpacity = this.options.opacity;
        if (baseOpacity <= 0) {
            return;
        }

        // Draw angled translucent rain streaks
        for (let i = 0; i < this.drops.length; i++) {
            const d = this.drops[i];
            const dx = d.length * this.slantRatio;
            cr.setSourceRGBA(0.76, 0.86, 0.98, d.alpha * baseOpacity);
            cr.setLineWidth(d.lineWidth);
            cr.moveTo(d.x - dx, d.y - d.length);
            cr.lineTo(d.x, d.y);
            cr.stroke();
        }

        // Draw subtle splash droplets
        const twoPi = Math.PI * 2;
        for (let i = 0; i < this.splashes.length; i++) {
            const p = this.splashes[i];
            const fade = Math.max(0, p.life / p.maxLife);
            cr.setSourceRGBA(0.84, 0.92, 1.0, fade * baseOpacity * 0.85);
            cr.arc(p.x, p.y, p.radius, 0, twoPi);
            cr.fill();
        }
    }

    clear() {
        this.drops = [];
        this.splashes = [];
    }
}

module.exports = { SpringRenderer };
