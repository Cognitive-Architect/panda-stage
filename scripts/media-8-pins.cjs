const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const files = [
  ['bin/ffmpeg.exe', 'media/ffmpeg.exe', '228d7a8556258de907fdb55f36850078ebc7680b84ec30d84ea02e99bec1d1eb'],
  ['bin/ffprobe.exe', 'media/ffprobe.exe', '0fde260f5abd35c9cafd96f594cc76365a780c1b73a90e35b6a3409ea1db1bf0'],
  ['README.txt', 'licenses/FFMPEG-BUILD.txt', 'af90ccd9d705c74cadb9c36918664353de0533eade19f7ccd5cbe6081c262001'],
  ['LICENSE', 'licenses/FFMPEG-GPL.txt', '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'],
];

exports.checkMedia8 = (dir, packaged) => {
  if (!dir || !path.isAbsolute(dir)) throw Error('PANDA_STAGE_MEDIA_8_DIR must locate the extracted 8.1.1 essentials directory.');
  return files.map(([source, to, sha]) => {
    const from = path.join(dir, packaged ? to : source);
    const stat = fs.lstatSync(from);
    if (!stat.isFile() || stat.size > 102000000 || createHash('sha256').update(fs.readFileSync(from)).digest('hex') !== sha) {
      throw Error('Unexpected Gyan 8.1.1 media file: ' + from);
    }
    return { from, to };
  });
};
