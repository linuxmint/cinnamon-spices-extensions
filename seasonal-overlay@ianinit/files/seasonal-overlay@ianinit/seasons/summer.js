'use strict';

const Cairo = imports.cairo;

/**
 * Summer renderer: warm yellow-green/amber glowing fireflies rendered with soft
 * Cairo radial gradients, slow meandering wander paths, asynchronous pulsing,
 * spawn/drift bias toward outer edges and lower half, and optional brief
 * landings on visible window top edges.
 */
class SummerRenderer {
    constructor(width, height, options) {
        this.width = Math.max(1, width);
        this.height = Math.max(1, height);
        this.options = Object.assign({
            opacity: 0.5,
            density: 0.45,
            windowInteraction: true
        }, options);

        this.fireflies = [];
        this._syncCount();
    }

    _targetCount() {
        const areaFactor = Math.min(2.0, Math.max(0.5, Math.sqrt((this.width * this.height) / (1920 * 1080))));
        return Math.min(72, Math.round((14 + this.options.density * 42) * areaFactor));
    }

    _biasedPosition() {
        // Bias spawn/drift toward outer edges and lower half so central text stays clear
        let x;
        if (Math.random() < 0.72) {
            // Outer 28% bands on left or right
            x = Math.random() < 0.5
                ? Math.random() * this.width * 0.28
                : this.width * (0.72 + Math.random() * 0.28);
        } else {
            x = Math.random() * this.width;
        }

        const y = Math.random() < 0.7
            ? this.height * (0.48 + Math.random() * 0.48)
            : this.height * (0.1 + Math.random() * 0.4);

        return { x, y };
    }

    _createFirefly() {
        const pos = this._biasedPosition();
        const isAmber = Math.random() < 0.35;
        const color = isAmber
            ? [1.0, 0.78, 0.28]  // warm amber
            : [0.82, 0.98, 0.36]; // yellow-green firefly glow

        return {
            x: pos.x,
            y: pos.y,
            angle: Math.random() * Math.PI * 2,
            angleVel: (Math.random() - 0.5) * 0.6,
            speed: 10 + Math.random() * 14,
            coreRadius: 1.5 + Math.random() * 1.4,
            glowRadius: 9 + Math.random() * 11,
            color,
            pulsePhase: Math.random() * Math.PI * 2,
            pulseSpeed: 0.7 + Math.random() * 1.3,
            // Landing state
            state: 'flying', // 'flying' | 'landed'
            windowId: null,
            landTimer: 0,
            landCooldown: 1.5 + Math.random() * 4.0
        };
    }

    _syncCount() {
        const target = this._targetCount();
        while (this.fireflies.length < target) {
            this.fireflies.push(this._createFirefly());
        }
        if (this.fireflies.length > target) {
            this.fireflies.length = target;
        }
    }

    _liftOff(f) {
        f.state = 'flying';
        f.windowId = null;
        f.landTimer = 0;
        f.landCooldown = 4.0 + Math.random() * 7.0;
        // Gently drift upward away from the window edge
        f.angle = -Math.PI / 2 + (Math.random() - 0.5) * 1.4;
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

        for (let i = 0; i < this.fireflies.length; i++) {
            const f = this.fireflies[i];
            f.x *= scaleX;
            f.y *= scaleY;
            if (f.state === 'landed') {
                this._liftOff(f);
            }
        }
        this._syncCount();
    }

    updateOptions(options) {
        const prevInteraction = this.options.windowInteraction;
        Object.assign(this.options, options);
        if (prevInteraction && !this.options.windowInteraction) {
            for (let i = 0; i < this.fireflies.length; i++) {
                if (this.fireflies[i].state === 'landed') {
                    this._liftOff(this.fireflies[i]);
                }
            }
        }
        this._syncCount();
    }

    onWindowChanged(windowId, _reason, _oldRect, _newRect) {
        for (let i = 0; i < this.fireflies.length; i++) {
            const f = this.fireflies[i];
            if (f.state === 'landed' && f.windowId === windowId) {
                this._liftOff(f);
            }
        }
    }

    onWorkspaceChanged() {
        for (let i = 0; i < this.fireflies.length; i++) {
            if (this.fireflies[i].state === 'landed') {
                this._liftOff(this.fireflies[i]);
            }
        }
    }

    update(dt, windowSurfaces, _bottomBounds) {
        const surfaces = this.options.windowInteraction ? (windowSurfaces || []) : [];

        for (let i = 0; i < this.fireflies.length; i++) {
            const f = this.fireflies[i];
            f.pulsePhase += f.pulseSpeed * dt;

            if (f.state === 'landed') {
                f.landTimer -= dt;
                let stillValid = false;
                for (let s = 0; s < surfaces.length; s++) {
                    const surf = surfaces[s];
                    if (surf.id === f.windowId && f.x >= surf.x && f.x <= surf.x2) {
                        f.y = surf.y - f.coreRadius;
                        stillValid = true;
                        break;
                    }
                }
                if (!stillValid || f.landTimer <= 0) {
                    this._liftOff(f);
                }
                continue;
            }

            // Smooth meandering wander
            f.angleVel += (Math.random() - 0.5) * 2.1 * dt;
            f.angleVel *= Math.max(0, 1 - dt * 1.4);
            f.angle += f.angleVel * dt;

            // Gentle drift bias back toward outer/lower zones when near screen center
            const centerX = this.width * 0.5;
            const normDistX = (f.x - centerX) / (this.width * 0.5);
            if (Math.abs(normDistX) < 0.25 && Math.random() < dt * 0.6) {
                const targetX = normDistX < 0 ? 0 : this.width;
                const pushAngle = Math.atan2(this.height * 0.72 - f.y, targetX - f.x);
                const diff = Math.atan2(Math.sin(pushAngle - f.angle), Math.cos(pushAngle - f.angle));
                f.angle += diff * dt * 0.5;
            }

            f.x += Math.cos(f.angle) * f.speed * dt;
            f.y += Math.sin(f.angle) * f.speed * dt;

            // Soft bounce at viewport boundaries
            const margin = 24;
            if (f.x < margin) {
                f.x = margin;
                f.angle = Math.atan2(Math.sin(f.angle), Math.abs(Math.cos(f.angle)));
            } else if (f.x > this.width - margin) {
                f.x = this.width - margin;
                f.angle = Math.atan2(Math.sin(f.angle), -Math.abs(Math.cos(f.angle)));
            }
            if (f.y < margin) {
                f.y = margin;
                f.angle = Math.atan2(Math.abs(Math.sin(f.angle)), Math.cos(f.angle));
            } else if (f.y > this.height - margin) {
                f.y = this.height - margin;
                f.angle = Math.atan2(-Math.abs(Math.sin(f.angle)), Math.cos(f.angle));
            }

            // Optional brief landing on visible window top edges
            if (f.landCooldown > 0) {
                f.landCooldown -= dt;
            } else if (surfaces.length > 0) {
                for (let s = 0; s < surfaces.length; s++) {
                    const surf = surfaces[s];
                    if (f.x >= surf.x + 8 && f.x <= surf.x2 - 8 && Math.abs(f.y - surf.y) < 10) {
                        if (Math.random() < 0.25) {
                            f.state = 'landed';
                            f.windowId = surf.id;
                            f.y = surf.y - f.coreRadius;
                            f.landTimer = 2.0 + Math.random() * 4.0;
                            break;
                        }
                    }
                }
            }
        }
    }

    draw(cr) {
        const baseOpacity = this.options.opacity;
        if (baseOpacity <= 0) {
            return;
        }

        const twoPi = Math.PI * 2;
        for (let i = 0; i < this.fireflies.length; i++) {
            const f = this.fireflies[i];
            // Asynchronous smooth pulse (lingers gently in dim state between glows)
            const wave = Math.sin(f.pulsePhase);
            const pulse = wave > -0.2 ? Math.pow((wave + 0.2) / 1.2, 2.0) : 0.04;
            const alpha = (0.15 + 0.85 * pulse) * baseOpacity;
            if (alpha <= 0.02) {
                continue;
            }

            const [r, g, b] = f.color;
            const grad = new Cairo.RadialGradient(
                f.x, f.y, 0,
                f.x, f.y, f.glowRadius * (0.75 + 0.35 * pulse)
            );
            grad.addColorStopRGBA(0.0, 1.0, 1.0, 0.9, alpha);
            grad.addColorStopRGBA(0.28, r, g, b, alpha * 0.72);
            grad.addColorStopRGBA(0.65, r, g, b, alpha * 0.18);
            grad.addColorStopRGBA(1.0, r, g, b, 0.0);

            cr.setSource(grad);
            cr.arc(f.x, f.y, f.glowRadius * 1.15, 0, twoPi);
            cr.fill();
        }
    }

    clear() {
        this.fireflies = [];
    }
}

module.exports = { SummerRenderer };
