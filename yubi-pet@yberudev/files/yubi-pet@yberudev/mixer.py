#!/usr/bin/env python3
"""Plays the sounds of a fight.

Cinnamon only sends names through standard input, and here everything is mixed into a single audio stream:
one stream per sound used more CPU than the whole fight.

  punch2 -0.4 0.8 1.05 0    plays punch2.wav: side (-1 to 1), volume, tone and delay in ms
  +beam 0 0.6               repeats beam.wav until "-beam" arrives
  !                         silences everything

It ends when the input closes and the sounds are over.

Usage: python3 mixer.py FOLDER          (the one that make_sounds.py filled)
"""

import ctypes
import os
import signal
import sys
import wave
from array import array
from sys import byteorder

RATE = 24000  # samples per second
FRAMES = 480  # samples per block (20 ms)
VOICES = 14  # sounds at the same time, at most
PATIENCE = 1500  # blocks without orders (30 s): somebody forgot about it

# Python is slow at mixing sample by sample. So a block is ONE big integer, with 32 bits for each sample: a single
# multiplication changes the volume of all of them, and a single addition mixes two sounds. For that, samples cannot
# be negative: they go from 0 to 65535, and silence is in the middle.
MIDDLE = 32768
LOUD = 256  # volume 1
WIDTH = 4  # bytes per sample
QUIET = array('I', [MIDDLE] * FRAMES).tobytes()


class Voice:
    """One sound being played."""

    def __init__(self, samples, side, volume, delay, loop):
        self.samples = samples
        self.left = int(LOUD * volume * min(1, 1 - side))
        self.right = int(LOUD * volume * min(1, 1 + side))
        self.position = -int(delay * RATE / 1000)  # negative: still waiting for its turn
        self.loop = loop  # the name to stop it with
        self.muted = False
        self.over = False

    def next(self):
        """Its next block."""
        start = self.position
        end = self.position = start + FRAMES
        block = QUIET[: WIDTH * max(0, -start)] + self.samples[WIDTH * max(0, start) : WIDTH * max(0, end)]
        while self.loop and len(block) < len(QUIET):  # from the beginning again
            self.position = FRAMES - len(block) // WIDTH
            block += self.samples[: WIDTH * self.position]
        self.over = self.muted or len(block) < len(QUIET)
        if self.muted:  # fades out in one block, without a click
            fade = [int((v - MIDDLE) * (1 - i / FRAMES)) + MIDDLE for i, v in enumerate(array('I', block))]
            block = array('I', fade).tobytes()
        return block + QUIET[len(block) :]


class Mixer:
    def __init__(self, folder):
        self.voices = []
        self.sounds = {}  # name: samples
        self.tuned = {}  # (name, tone): the same, ready to play
        for file in os.listdir(folder):
            name, extension = os.path.splitext(file)
            if extension == '.wav':
                with wave.open(os.path.join(folder, file)) as sound:
                    if (sound.getnchannels(), sound.getsampwidth(), sound.getframerate()) == (1, 2, RATE):
                        self.sounds[name] = array('h', sound.readframes(sound.getnframes()))

    def tune(self, name, tone):
        """A sound with another tone: 2 is an octave up, and half as long."""
        tone = round(tone * 25) / 25  # close enough, and this way most of them can be used again
        if (name, tone) not in self.tuned:
            samples = self.sounds[name]
            if tone != 1:  # between two samples, takes the point of the line that joins them
                places = [i * tone for i in range(int((len(samples) - 1) / tone))]
                samples = [samples[i := int(p)] + (samples[i + 1] - samples[i]) * (p - i) for p in places]
            self.tuned[name, tone] = array('I', [int(v) + MIDDLE for v in samples]).tobytes()
        return self.tuned[name, tone]

    def order(self, line):
        name, *numbers = line.split()
        base = name.lstrip('+-')
        if name == '!':
            self.mute(self.voices)
        elif name[0] == '-':  # on its own: everything that loops
            self.mute(voice for voice in self.voices if voice.loop and base in ('', voice.loop))
        elif base in self.sounds:
            side, volume, tone, delay = [float(v) for v in numbers] + [0, 1, 1, 0][len(numbers) :]
            if len(self.voices) >= VOICES:
                self.mute([voice for voice in self.voices if not voice.loop and not voice.muted][:1])
            loop = base if name[0] == '+' else None
            self.voices.append(Voice(self.tune(base, tone), side, volume, delay, loop))

    @staticmethod
    def mute(voices):
        for voice in voices:
            voice.muted = True

    def block(self):
        """The next block of the mix: 16 bits per sample, left and right in turns."""
        out = array('h', bytes(2 * 2 * FRAMES))
        if not self.voices:
            return out.tobytes()
        blocks = [(int.from_bytes(voice.next(), byteorder), voice.left, voice.right) for voice in self.voices]
        self.voices = [voice for voice in self.voices if not voice.over]
        for side in (0, 1):
            mix = sum(block * volumes[side] for block, *volumes in blocks)
            silence = sum(MIDDLE * volumes[side] for _, *volumes in blocks)
            samples = [(v - silence) // LOUD for v in array('I', mix.to_bytes(len(QUIET), byteorder))]
            if max(samples) > 32767 or min(samples) < -32768:
                samples = [max(-32768, min(32767, v)) for v in samples]
            out[side::2] = array('h', samples)
        return out.tobytes()


class Output:
    """The audio stream, through libpulse (PipeWire serves it too)."""

    class Format(ctypes.Structure):
        _fields_ = [('format', ctypes.c_int), ('rate', ctypes.c_uint32), ('channels', ctypes.c_uint8)]

    class Buffer(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint32) for name in ('maximum', 'target', 'prebuffer', 'minimum', 'fragment')]

    def __init__(self):
        block, automatic, little_endian_16_bits, playback = 4 * FRAMES, 2**32 - 1, 3, 1
        self.pulse = ctypes.CDLL('libpulse-simple.so.0')
        self.pulse.pa_simple_new.restype = ctypes.c_void_p
        self.pulse.pa_simple_write.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_void_p]
        self.pulse.pa_simple_drain.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self.stream = self.pulse.pa_simple_new(
            None,
            b'Yubi & Kaji',
            playback,
            None,
            b'Fight',
            ctypes.byref(self.Format(little_endian_16_bits, RATE, 2)),
            None,
            ctypes.byref(self.Buffer(automatic, 2 * block, block, block, automatic)),
            None,
        )
        if not self.stream:
            raise OSError('no sound server')

    def play(self, block):  # waits until there is room for it
        if self.pulse.pa_simple_write(self.stream, block, len(block), None) < 0:
            raise OSError('the sound server is gone')

    def finish(self):
        self.pulse.pa_simple_drain(self.stream, None)


def main(folder):
    signal.alarm(5)  # if the sound server hangs, this ends by itself after 5 s
    mixer, output = Mixer(folder), Output()
    os.set_blocking(0, False)
    rest, is_open, quiet = b'', True, 0
    while (is_open or mixer.voices) and quiet < PATIENCE:
        try:
            data = os.read(0, 4096) if is_open else None
        except BlockingIOError:
            data = None
        quiet = 0 if data else quiet + 1
        if data == b'':
            is_open = False
            mixer.order('-')  # with nobody left to stop them, nothing loops
        elif data:
            *lines, rest = (rest + data).split(b'\n')
            for line in lines:
                try:
                    mixer.order(line.decode())
                except (ValueError, IndexError):
                    pass  # a broken order does not end the sounds
        output.play(mixer.block())
        signal.alarm(5)
    output.finish()


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except (OSError, IndexError, KeyboardInterrupt):
        pass  # no audio: the fight goes on in silence
