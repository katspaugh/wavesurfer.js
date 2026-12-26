// Colorize plugin

import WaveSurfer from 'wavesurfer.js'
import Colorize from 'wavesurfer.js/dist/plugins/colorize.esm.js'

// Create an instance of WaveSurfer
const ws = WaveSurfer.create({
  container: '#waveform',
  // A translucent color, to see the frequencies in the played part, too
  progressColor: 'rgba(0, 0, 0, 0.5)',
  url: '/examples/audio/stereo.mp3',
  normalize: true,
  minPxPerSec: 50,
  plugins: [
    // Register the plugin
    Colorize.create({
      // From low to high frequencies
      colors: ['#e6194b', '#ff8c1a', '#e6c700', '#2eb84d', '#1fa3d9', '#7a4dff'],
      frequencyMin: 80,
      frequencyMax: 4000,
    }),
  ],
})

ws.on('interaction', () => {
  ws.play()
})

/*
<html>
  <div id="waveform"></div>
  <p>
    📖 <a href="https://wavesurfer.xyz/docs/classes/plugins_colorize.ColorizePlugin">Colorize plugin docs</a>
  </p>
</html>
*/
