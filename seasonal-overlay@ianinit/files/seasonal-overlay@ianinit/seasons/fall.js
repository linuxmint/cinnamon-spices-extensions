'use strict';

const LEAF_COLORS = [
    [0.78, 0.22, 0.14], // crimson
    [0.88, 0.42, 0.12], // burnt orange
    [0.92, 0.64, 0.14], // amber
    [0.86, 0.72, 0.18], // gold
    [0.68, 0.28, 0.16]  // russet
];

/**
 * Fall renderer: multi-colored autumn leaves drawn with simple Cairo paths,
 * tumbling/swaying rotation, occasional wind gusts, and brief resting/sliding
 * along visible window top edges.
 */
class FallRenderer {
    constructor(width, height, options) {
        this.width = Math.max(1, width);
        this.height = Math.max(1, height);
        this.options = Object.assign({
            opacity: 0.5,
            density: 0.45,
            windowInteraction: true
        }, options);

        this.leaves = [];
        this.time = 0;

        // Occasional wind gust state
        this._gustStrength = 0;
        this._gustTarget = 0;
        this._gustTimer = 3 + Math.random() * 6;

        this._syncLeafCount();
    }

    _targetCount() {
        const areaFactor = Math.min(2.0, Math.max(0.5, Math.sqrt((this.width * this.height) / (1920 * 1080))));
        return Math.min(90, Math.round((16 + this.options.density * 48) * areaFactor));
    }

    _createLeaf(randomY) {
        const size = 6 + Math.random() * 7;
        const color = LEAF_COLORS[Math.floor(Math.random() * LEAF_COLORS.length)];
        return {
            x: Math.random() * this.width,
            y: randomY ? Math.random() * this.height : -size * 2 - Math.random() * 40,
            size,
            color,
            speedY: 28 + Math.random() * 28,
            swayAmp: 22 + Math.random() * 32,
            swayFreq: 0.8 + Math.random() * 1.1,
            phase: Math.random() * Math.PI * 2,
            rot: Math.random() * Math.PI * 2,
            rotSpeed: (Math.random() - 0.5) * 2.2,
            flipPhase: Math.random() * Math.PI * 2,
            flipSpeed: 1.4 + Math.random() * 1.8,
            alpha: 0.65 + Math.random() * 0.35,
            passThrough: Math.random() < 0.4,
            // Resting on window top edge state
            state: 'falling', // 'falling' | 'resting'
            windowId: null,
            restY: 0,
            restTimer: 0,
            slideVx: 0
        };
    }

    _syncLeafCount() {
        const target = this._targetCount();
        while (this.leaves.length < target) {
            this.leaves.push(this._createLeaf(true));
        }
        if (this.leaves.length > target) {
            this.leaves.length = target;
        }
    }

    _releaseLeaf(leaf, impulseX) {
        leaf.state = 'falling';
        leaf.windowId = null;
        leaf.restTimer = 0;
        leaf.slideVx = impulseX || 0;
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

    _updateGust(dt) {
        this._gustTimer -= dt;
        if (this._gustTimer <= 0) {
            if (Math.abs(this._gustTarget) > 10) {
                // End gust
                this._gustTarget = 0;
                this._gustTimer = 5 + Math.random() * 8;
            } else {
                // Start a new gust
                const dir = Math.random() < 0.7 ? 1 : -1;
                this._gustTarget = dir * (65 + Math.random() * 90);
                this._gustTimer = 1.6 + Math.random() * 2.2;
            }
        }
        // Smooth ease toward target gust
        this._gustStrength += (this._gustTarget - this._gustStrength) * Math.min(1, dt * 1.8);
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

        for (let i = 0; i < this.leaves.length; i++) {
            const leaf = this.leaves[i];
            leaf.x *= scaleX;
            leaf.y *= scaleY;
            if (leaf.state === 'resting') {
                this._releaseLeaf(leaf, 0);
            }
        }
        this._syncLeafCount();
    }

    updateOptions(options) {
        const prevInteraction = this.options.windowInteraction;
        Object.assign(this.options, options);
        if (prevInteraction && !this.options.windowInteraction) {
            for (let i = 0; i < this.leaves.length; i++) {
                if (this.leaves[i].state === 'resting') {
                    this._releaseLeaf(this.leaves[i], 0);
                }
            }
        }
        this._syncLeafCount();
    }

    onWindowChanged(windowId, _reason, _oldRect, _newRect) {
        for (let i = 0; i < this.leaves.length; i++) {
            const leaf = this.leaves[i];
            if (leaf.state === 'resting' && leaf.windowId === windowId) {
                this._releaseLeaf(leaf, (Math.random() - 0.5) * 60);
            }
        }
    }

    onWorkspaceChanged() {
        for (let i = 0; i < this.leaves.length; i++) {
            if (this.leaves[i].state === 'resting') {
                this._releaseLeaf(this.leaves[i], 0);
            }
        }
    }

    update(dt, windowSurfaces, bottomBounds) {
        this.time += dt;
        this._updateGust(dt);

        const surfaces = this.options.windowInteraction ? (windowSurfaces || []) : [];
        const bounds = (bottomBounds && bottomBounds.length > 0)
            ? bottomBounds
            : [{ x: 0, x2: this.width, y: this.height }];

        for (let i = 0; i < this.leaves.length; i++) {
            const leaf = this.leaves[i];

            if (leaf.state === 'resting') {
                leaf.restTimer -= dt;
                // Find the surface segment the leaf is currently on
                let surf = null;
                for (let s = 0; s < surfaces.length; s++) {
                    const cand = surfaces[s];
                    if (cand.id === leaf.windowId && leaf.x >= cand.x && leaf.x <= cand.x2) {
                        surf = cand;
                        break;
                    }
                }

                if (!surf || leaf.restTimer <= 0) {
                    this._releaseLeaf(leaf, this._gustStrength * 0.4);
                } else {
                    // Slight sliding when wind gust blows strongly
                    if (Math.abs(this._gustStrength) > 28) {
                        leaf.x += (this._gustStrength * 0.35) * dt;
                    }
                    leaf.y = surf.y - leaf.size * 0.22;
                    continue;
                }
            }

            // Falling leaf motion
            const prevY = leaf.y;
            const swayX = Math.sin(this.time * leaf.swayFreq + leaf.phase) * leaf.swayAmp;
            leaf.slideVx *= Math.max(0, 1 - dt * 1.5);
            leaf.x += (swayX + this._gustStrength + leaf.slideVx) * dt;
            leaf.y += leaf.speedY * dt;
            leaf.rot += (leaf.rotSpeed + this._gustStrength * 0.015) * dt;
            leaf.flipPhase += leaf.flipSpeed * dt;

            if (leaf.x < -30) {
                leaf.x = this.width + 30;
            } else if (leaf.x > this.width + 30) {
                leaf.x = -30;
            }

            // Brief resting on visible window top edges
            if (!leaf.passThrough && surfaces.length > 0 && Math.abs(this._gustStrength) < 75) {
                let landed = false;
                for (let s = 0; s < surfaces.length; s++) {
                    const surf = surfaces[s];
                    if (leaf.x >= surf.x && leaf.x <= surf.x2 && prevY <= surf.y + 2 && leaf.y >= surf.y - leaf.size * 0.25) {
                        leaf.state = 'resting';
                        leaf.windowId = surf.id;
                        leaf.restY = surf.y - leaf.size * 0.22;
                        leaf.y = leaf.restY;
                        leaf.restTimer = 2.0 + Math.random() * 4.5;
                        landed = true;
                        break;
                    }
                }
                if (landed) {
                    continue;
                }
            }

            const bottomY = this._findBottomY(leaf.x, bounds);
            if (leaf.y > bottomY + leaf.size * 2) {
                this.leaves[i] = this._createLeaf(false);
            }
        }
    }

    draw(cr) {
        const baseOpacity = this.options.opacity;
        if (baseOpacity <= 0) {
            return;
        }

        for (let i = 0; i < this.leaves.length; i++) {
            const leaf = this.leaves[i];
            const [r, g, b] = leaf.color;
            const alpha = leaf.alpha * baseOpacity;
            const s = leaf.size;

            cr.save();
            cr.translate(leaf.x, leaf.y);

            if (leaf.state === 'resting') {
                cr.rotate(Math.sin(leaf.phase) * 0.22);
                cr.scale(1.0, 0.42);
            } else {
                cr.rotate(leaf.rot);
                const flipScale = 0.28 + 0.72 * Math.abs(Math.cos(leaf.flipPhase));
                cr.scale(1.0, flipScale);
            }

            // Simple pointed autumn leaf Bézier silhouette
            cr.newPath();
            cr.moveTo(-s, 0);
            cr.curveTo(-s * 0.35, -s * 0.62, s * 0.35, -s * 0.62, s, 0);
            cr.curveTo(s * 0.35, s * 0.62, -s * 0.35, s * 0.62, -s, 0);
            cr.closePath();

            cr.setSourceRGBA(r, g, b, alpha);
            cr.fillPreserve();

            // Subtle darker outline / midrib vein
            cr.setSourceRGBA(r * 0.65, g * 0.6, b * 0.55, alpha * 0.65);
            cr.setLineWidth(0.75);
            cr.stroke();

            cr.moveTo(-s * 0.75, 0);
            cr.lineTo(s * 0.68, 0);
            cr.stroke();

            cr.restore();
        }
    }

    clear() {
        this.leaves = [];
    }
}

module.exports = { FallRenderer };
