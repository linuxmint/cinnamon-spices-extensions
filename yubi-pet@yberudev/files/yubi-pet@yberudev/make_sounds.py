#!/usr/bin/env python3
"""Makes the sounds of Yubi and Kaji.

No sound comes with the extension: they are all synthesized here, in the style of old game consoles, from
square and triangle waves and "stepped" noise (a random value, repeated for a few samples).

Usage: python3 make_sounds.py FOLDER

The extension runs this only once, at low priority. It takes a few seconds and leaves in FOLDER one .wav file
per sound (24 kHz, mono), with its volume already set (the peak, in the SOUNDS table) and ready for mixer.py.
"""

import os
import random
import struct
import sys
import tempfile
import wave
from math import exp, pi, sin

RATE = 24000  # samples per second


# ---------- building blocks ----------
def triangle(phase):
    return 4 * abs((phase % 1) - 0.5) - 1


def square(phase, duty=0.5):
    return 1.0 if phase % 1 < duty else -1.0


def glide(a, b, k):
    """From a to b, in equal musical intervals (k goes from 0 to 1)."""
    return a * (b / a) ** k


def decay(t, seconds):
    return exp(-t / seconds)


def noise(seed):
    source = random.Random(seed)
    return lambda: source.uniform(-1, 1)


def sound(ms, sample):
    """sample(t, k) gives one sample: t in seconds, k from 0 to 1."""
    n = int(RATE * ms / 1000)
    return [sample(i / RATE, i / n) for i in range(n)]


class Oscillator:
    """Keeps its phase, so that the frequency can change freely."""

    def __init__(self, shape=triangle):
        self.phase = 0
        self.shape = shape

    def __call__(self, frequency, *args):
        self.phase += frequency / RATE
        return self.shape(self.phase, *args)


class SteppedNoise:
    """Console noise: the lower the rate, the deeper it sounds."""

    def __init__(self, seed):
        self.next = noise(seed)
        self.phase = 1
        self.value = 0

    def __call__(self, rate):
        self.phase += rate / RATE
        if self.phase >= 1:
            self.phase %= 1
            self.value = self.next()
        return self.value


class Filter:
    """Low-pass, band-pass and high-pass at the same time."""

    def __init__(self, damping=0.8):
        self.low = self.band = 0
        self.damping = damping

    def __call__(self, x, frequency):
        g = 2 * sin(pi * min(frequency, 3800) / RATE / 2)
        for _ in range(2):
            self.low += g * self.band
            high = x - self.low - self.damping * self.band
            self.band += g * high
        return self.low, self.band, high


def chord(notes, seconds, duty=0.25):
    """Soft chord of square waves."""
    voices, tone = [Oscillator(square) for _ in notes], Filter(1.1)

    def sample(t):
        vibrato = 1 + 0.004 * sin(2 * pi * 5.5 * t)
        x = sum(voice(note * vibrato, duty) for voice, note in zip(voices, notes)) / len(notes)
        return tone(x, 700 + 2400 * decay(t, seconds))[0] * decay(t, seconds) * min(1, t / 0.003)

    return sample


def endless(samples, ms):
    """Makes a sound loop without a click: blends its end into its beginning."""
    n = int(RATE * ms / 1000)
    m = len(samples) - n
    return [samples[i] * (i / m) + samples[n + i] * (1 - i / m) if i < m else samples[i] for i in range(n)]


# ---------- hits ----------
def punch(ms, noise_from, noise_to, noise_s, tone_from, tone_to, tone_s, seed, crack=0):
    """A crack of noise, a deep thump and some body in the mids (which is what laptop speakers can play)."""
    dirt, deep, mids, tone = SteppedNoise(seed), Oscillator(), Oscillator(), Filter(1.1)

    def sample(t, k):
        x = 0.75 * dirt(glide(noise_from, noise_to, min(1, t / noise_s / 3))) * decay(t, noise_s)
        if crack and t > crack:
            x += 0.5 * dirt(noise_from) * decay(t - crack, noise_s * 0.5)
        note = glide(tone_from, tone_to, min(1, t / tone_s / 2))
        body = 0.9 * deep(note) * decay(t, tone_s) + 0.8 * mids(note * 2.7) * decay(t, tone_s * 0.55)
        return tone(x, 3600)[0] + body * min(1, t / 0.001)

    return sound(ms, sample)


def block():
    """Guard: short metal."""
    a, b, dirt = Oscillator(), Oscillator(), SteppedNoise(3)
    return sound(
        120, lambda t, k: (0.6 * a(1180) + 0.45 * b(1790)) * decay(t, 0.026) + 0.5 * dirt(9000) * decay(t, 0.006)
    )


def slam():
    """Flattened on the floor: a boom and little stones falling."""
    dirt, deep, tone, dice = SteppedNoise(8), Oscillator(), Filter(1.0), random.Random(9)
    stones = [
        (dice.uniform(0.14, 0.6), dice.uniform(0.25, 0.8), dice.uniform(700, 1900), Oscillator()) for _ in range(13)
    ]

    def sample(t, k):
        x = tone(dirt(glide(5200, 420, min(1, t / 0.35))) * decay(t, 0.15), 2600)[0]
        x += 1.1 * deep(glide(150, 46, min(1, t / 0.25))) * decay(t, 0.19)
        for start, volume, note, voice in stones:
            if start < t < start + 0.05:
                x += 0.28 * volume * (1 - t) * voice(note) * decay(t - start, 0.012)
        return x

    return sound(720, sample)


def wall():
    """Against the side of the screen: rattling sheet metal."""
    dirt, a, b, deep, tone = SteppedNoise(12), Oscillator(), Oscillator(), Oscillator(), Filter(1.0)

    def sample(t, k):
        crash = tone(dirt(glide(6500, 1200, min(1, t / 0.1))) * decay(t, 0.05), 3300)[0]
        thump = 0.9 * deep(glide(170, 62, min(1, t / 0.15))) * decay(t, 0.1)
        return crash + thump + (0.32 * a(311) + 0.26 * b(466)) * (0.6 + 0.4 * sin(2 * pi * 27 * t)) * decay(t, 0.13)

    return sound(480, sample)


def knock():
    """A log."""

    def sample(t, k):
        x = sin(2 * pi * 760 * t) * decay(t, 0.02) + 0.55 * sin(2 * pi * 1210 * t) * decay(t, 0.013)
        return (x + 0.5 * sin(2 * pi * 330 * t) * decay(t, 0.03)) * min(1, t / 0.0006)

    return sound(130, sample)


# ---------- movement ----------
def wind(ms, start, middle, end, seed, damping=0.55):
    """A gust passing by: rises and falls."""
    air, tone = noise(seed), Filter(damping)

    def sample(t, k):
        pitch = glide(start, middle, k * 2) if k < 0.5 else glide(middle, end, k * 2 - 1)
        return tone(air(), pitch)[1] * sin(pi * k) ** 1.5

    return sound(ms, sample)


def teleport():
    """Three steps up."""
    voice, tone, notes = Oscillator(square), Filter(1.2), [620, 930, 1395, 1860]
    return sound(135, lambda t, k: tone(voice(notes[min(3, int(k * 4))], 0.25), 3400)[0] * (1 - k) ** 0.8)


def launch():
    """Thrown through the air: a falling whistle."""
    voice = Oscillator()

    def sample(t, k):
        return voice(glide(980, 300, k) * (1 + 0.03 * sin(2 * pi * 17 * t))) * min(1, t / 0.02) * (1 - k) ** 0.7

    return sound(420, sample)


def poof():
    """Smoke."""
    air, tone = noise(41), Filter(0.9)
    return sound(190, lambda t, k: tone(air(), glide(1700, 420, k))[0] * min(1, t / 0.007) * decay(t, 0.05))


def whirl():
    """Ear hurricane."""
    air, tone, voice, turn = noise(61), Filter(0.45), Oscillator(), [0]

    def sample(t, k):
        turn[0] += (5 + 8 * k) / RATE
        near = 0.5 + 0.5 * sin(2 * pi * turn[0])
        gust = tone(air(), 500 + 1500 * near + 600 * k)[1] * (0.5 + 0.5 * near)
        return (gust + 0.3 * voice(glide(190, 520, k))) * min(1, t / 0.06, (1 - k) * 6)

    return sound(820, sample)


def bounce():
    """A spring."""
    voice = Oscillator()

    def sample(t, k):
        note = glide(170, 540, k * 2.2) if k < 0.45 else glide(540, 330, (k - 0.45) / 0.55)
        return voice(note * (1 + 0.06 * sin(2 * pi * 24 * t))) * min(1, t / 0.004) * (1 - k) ** 1.1

    return sound(260, sample)


def slash():
    """They cross at the speed of light."""
    air, tone, voice = noise(101), Filter(0.3), Oscillator()

    def sample(t, k):
        x = tone(air(), glide(1500, 3700, min(1, k * 1.8)))[1] + 0.22 * voice(glide(1500, 2700, min(1, k * 2)))
        return x * (sin(pi * min(1, k * 2.4) / 2) ** 2) * (1 - k) ** 1.4

    return sound(300, sample)


# ---------- energy ----------
def charge(ms, start, end):
    """Gathering energy: rises and trembles more and more."""
    voice, edge, air, tone, turn = Oscillator(), Oscillator(square), noise(4), Filter(0.7), [0]

    def sample(t, k):
        turn[0] += (8 + 20 * k) / RATE
        note = glide(start, end, k**1.3)
        x = 0.7 * voice(note) + 0.13 * edge(note * 1.5, 0.25) + 0.55 * tone(air(), glide(400, 2800, k))[1]
        return x * (0.62 + 0.38 * sin(2 * pi * turn[0])) * (0.12 + 0.88 * k**1.4) * min(1, (1 - k) * 40)

    return sound(ms, sample)


def beam():
    """Continuous beam (it loops)."""
    a, b, c, dirt, tone = Oscillator(square), Oscillator(square), Oscillator(), SteppedNoise(21), Filter(0.9)

    def sample(t, k):
        x = 0.4 * a(100 + 2.5 * sin(2 * pi * 5 * t), 0.3) + 0.3 * b(151, 0.2) + 0.35 * c(300) + 0.5 * dirt(5200)
        return tone(x * (0.8 + 0.2 * sin(2 * pi * 25 * t)), 1900 + 700 * sin(2 * pi * 7.5 * t))[0]

    return endless(sound(480, sample), 400)


def spark():
    """Short electric shock."""
    voice, dirt, tone = Oscillator(square), SteppedNoise(31), Filter(1.0)

    def sample(t, k):
        buzz = voice(glide(1500, 380, k) * (1 + 0.5 * sin(2 * pi * 90 * t)), 0.3)
        return tone(0.6 * buzz + 0.6 * dirt(8000), 3300)[0] * decay(t, 0.028)

    return sound(95, sample)


def explode(ms, seconds, note, seed):
    """Blast: noise that gets deeper and deeper."""
    dirt, rumble, deep, tone, dark = SteppedNoise(seed), SteppedNoise(seed + 1), Oscillator(), Filter(1.0), Filter(0.9)

    def sample(t, k):
        x = tone(dirt(glide(9000, 260, min(1, t / seconds / 2.4))) * decay(t, seconds), 3000)[0]
        x += 0.8 * dark(rumble(2400) * decay(t, seconds * 0.7), 620)[0]
        x += 1.1 * deep(glide(note, 34, min(1, t / seconds / 1.3))) * decay(t, seconds * 0.9)
        return x * min(1, (1 - k) * 8)

    return sound(ms, sample)


def shot():
    """Little carrot."""
    voice, tone = Oscillator(square), Filter(1.2)
    return sound(140, lambda t, k: tone(voice(glide(1250, 300, k**0.7), 0.5), 2900)[0] * (1 - k) ** 1.2)


def shuriken():
    """Spinning metal star."""
    a, b, air, tone = Oscillator(), Oscillator(), noise(51), Filter(0.35)

    def sample(t, k):
        x = (0.5 * a(2350) + 0.4 * b(3140)) * decay(t, 0.05) + 1.1 * tone(air(), 3300)[1] * decay(t, 0.045)
        return x * (0.55 + 0.45 * sin(2 * pi * 42 * t))

    return sound(170, sample)


def power():
    """The transformation: energy rising for 1.5 s, an explosion and a shiny tail."""
    # its filters were tuned at 44.1 kHz: at another rate, their steps and the noise need adjusting to sound alike
    ratio = 44100 / RATE

    def step(a):
        return 1 - (1 - a) ** ratio

    air, volume = noise(5), ratio**-0.5
    length, blast = 2.9, 1.5
    state = {'phase': 0.0, 'phase2': 0.0, 'low': 0.0, 'low2': 0.0}

    def rising(t, x):  # a tone and a breath, trembling faster and faster
        k = t / blast
        note = 90 + 620 * k * k
        state['phase'] += note / RATE
        state['phase2'] += note * 1.505 / RATE
        state['low'] += step(0.06 + 0.12 * k + 0.25 * k * k) * (x - state['low'])
        tone = 2 * abs(2 * (state['phase'] % 1) - 1) - 1
        tremble = 0.7 + 0.3 * sin(2 * pi * (9 + 22 * k) * t)
        fade = (0.15 + 0.85 * k) * min(1, (blast - t) / 0.01 + 0.2)
        return (0.45 * tone + 0.18 * sin(2 * pi * state['phase2']) + 0.8 * state['low']) * tremble * fade

    def exploding(t, x):
        state['low2'] += step(0.35 * exp(-t / 0.25) + 0.03) * (x - state['low2'])
        boom = sin(2 * pi * (45 * t + 8 * (1 - exp(-t / 0.06)))) * exp(-t / 0.32)
        ring = sum(sin(2 * pi * note * t) for note in (784, 1175, 1568)) / 3
        shine = 0.22 * ring * exp(-t / 0.4) * (0.7 + 0.3 * sin(2 * pi * 11 * t))
        return (1.2 * boom + 1.3 * state['low2'] * exp(-t / 0.35) + shine) * min(1, (length - blast - t) / 0.2)

    def sample(t, k):
        x = air() * volume
        return rising(t, x) if t < blast else exploding(t - blast, x)

    return sound(length * 1000, sample)


# ---------- signs and music ----------
def banner():
    """The anime banner slides in: a swoosh and a chord."""
    swoosh, notes = wind(260, 500, 2800, 900, 71), chord((220, 329.6, 440), 0.16)

    def sample(t, k):
        return (1.1 * swoosh[int(t * RATE)] if t < 0.259 else 0) + (0.9 * notes(t - 0.11) if t > 0.11 else 0)

    return sound(520, sample)


def fight():
    """FIGHT!: two band hits and a cymbal."""
    first, second = chord((293.7, 440, 587.3), 0.07), chord((349.2, 523.3, 698.5), 0.3)
    dirt, tone = SteppedNoise(81), Filter(0.8)

    def sample(t, k):
        x = first(t) if t < 0.15 else 1.1 * second(t - 0.15)
        if t > 0.15:
            x += 0.35 * tone(dirt(9500), 3500)[2] * decay(t - 0.15, 0.16)
        return x * min(1, (1 - k) * 10)

    return sound(950, sample)


def combo():
    """Hit counter."""
    voice, tone, notes = Oscillator(square), Filter(1.2), (784, 988, 1175, 1568)

    def sample(t, k):
        return tone(voice(notes[min(3, int(t / 0.05))], 0.5), 2600)[0] * (0.9 if t < 0.15 else decay(t - 0.15, 0.05))

    return sound(300, sample)


def victory():
    """Fanfare."""
    # (start, length, note), with times in seconds
    melody = [
        (0, 0.1, 392),
        (0.12, 0.1, 392),
        (0.24, 0.2, 523.3),
        (0.46, 0.1, 659.3),
        (0.58, 0.1, 587.3),
        (0.70, 0.1, 659.3),
        (0.82, 0.75, 784),
    ]
    harmony = [
        (0, 0.1, 261.6),
        (0.12, 0.1, 261.6),
        (0.24, 0.2, 329.6),
        (0.46, 0.1, 392),
        (0.58, 0.1, 392),
        (0.70, 0.1, 392),
        (0.82, 0.75, 523.3),
    ]
    bass = [(0, 0.2, 130.8), (0.24, 0.2, 130.8), (0.46, 0.1, 98), (0.58, 0.2, 98), (0.82, 0.75, 130.8)]
    drums = (0, 0.24, 0.46, 0.70, 0.82)
    voices = [
        (melody, Oscillator(square), 0.5, (0.25,)),
        (harmony, Oscillator(square), 0.3, (0.5,)),
        (bass, Oscillator(), 0.7, ()),
    ]
    dirt, tone = SteppedNoise(91), Filter(1.1)

    def sample(t, k):
        x = 0
        for notes, voice, volume, duty in voices:
            for start, length, note in notes:
                if start <= t < start + length + 0.05:
                    release = 1 if t < start + length else max(0, 1 - (t - start - length) / 0.05)
                    envelope = min(1, (t - start) / 0.004) * release * (0.65 + 0.35 * decay(t - start, 0.08))
                    vibrato = 0.006 * sin(2 * pi * 6 * t) if length > 0.5 and t - start > 0.2 else 0
                    x += volume * envelope * voice(note * (1 + vibrato), *duty)
                    break
        for start in drums:
            if start <= t < start + 0.08:
                x += 0.25 * dirt(7000) * decay(t - start, 0.02)
        return tone(x, 3000)[0] * min(1, (1 - k) * 12)

    return sound(1720, sample)


def chime():
    """Silence... and a sparkle."""
    partials = ((1568, 0.6, 0.2), (3151, 0.3, 0.11), (4390, 0.16, 0.06))

    def sample(t, k):
        x = sum(volume * sin(2 * pi * note * t) * decay(t, seconds) for note, volume, seconds in partials)
        return x * min(1, t / 0.002) * min(1, (1 - k) * 8)

    return sound(620, sample)


# name: (how to make it, its peak)
SOUNDS = {
    'punch1': (lambda: punch(95, 9000, 3200, 0.018, 300, 120, 0.032, 1), 0.267),
    'punch2': (lambda: punch(190, 7500, 1700, 0.036, 235, 78, 0.062, 2), 0.334),
    'punch3': (lambda: punch(440, 6500, 700, 0.085, 190, 50, 0.13, 5, 0.035), 0.34),
    'block': (block, 0.176),
    'slam': (slam, 0.304),
    'wall': (wall, 0.31),
    'knock': (knock, 0.365),
    'swish': (lambda: wind(170, 800, 3000, 1100, 6), 0.045),
    'whoosh': (lambda: wind(330, 420, 2000, 600, 7), 0.058),
    'zip': (teleport, 0.075),
    'launch': (launch, 0.046),
    'poof': (poof, 0.154),
    'whirl': (whirl, 0.086),
    'bounce': (bounce, 0.11),
    'slash': (slash, 0.101),
    'charge': (lambda: charge(1100, 110, 700), 0.106),
    'beam': (beam, 0.119),
    'spark': (spark, 0.123),
    'explode': (lambda: explode(1250, 0.3, 125, 13), 0.283),
    'shot': (shot, 0.064),
    'shuriken': (shuriken, 0.106),
    'power': (power, 0.5),
    'banner': (banner, 0.147),
    'fight': (fight, 0.171),
    'combo': (combo, 0.037),
    'victory': (victory, 0.159),
    'chime': (chime, 0.062),
}
LOOPS = ('beam',)


def save(path, samples, peak, loops):
    if not loops:  # centered, and with a short fade at the end: no clicks
        middle, fade = sum(samples) / len(samples), min(len(samples), 72)
        samples = [v - middle for v in samples]
        samples[-fade:] = [v * (1 - i / fade) for i, v in enumerate(samples[-fade:])]
    gain = peak / max(map(abs, samples)) * 32767
    with wave.open(path, 'w') as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes(b''.join(struct.pack('<h', int(v * gain)) for v in samples))


def main(folder):
    os.nice(19)
    parent = os.path.dirname(os.path.abspath(folder))
    os.makedirs(parent, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=parent) as work:  # the folder only shows up when it is complete
        ready = os.path.join(work, 'sounds')
        os.mkdir(ready)
        for name, (make, peak) in SOUNDS.items():
            save(os.path.join(ready, name + '.wav'), make(), peak, name in LOOPS)
        if not os.path.exists(folder):  # never touches a folder that is already there
            os.rename(ready, folder)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('Usage: python3 make_sounds.py FOLDER')
    main(sys.argv[1])
