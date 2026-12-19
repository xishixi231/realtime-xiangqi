/* 主办方记录保存在工作区之外；工作区 .session.json 仅供选手查时。 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function create(root, clock) {
  const dir = path.join(path.resolve(root), '.sessions');
  const fileFor = workspace => path.join(dir,
    crypto.createHash('sha256').update(path.basename(path.resolve(workspace)).toLowerCase(), 'utf8').digest('hex') + '.json');

  function read(workspace) {
    const file = fileFor(workspace);
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      const start = value.startedAt == null ? null : new Date(value.startedAt);
      if ((!start && !value.sealedAt) || (start && (!Number.isFinite(start.getTime()) || !Number.isFinite(+value.minutes) || !(+value.minutes > 0)))) return null;
      return Object.assign({}, value, { file, start,
        end: start && Number.isFinite(+value.minutes) ? new Date(start.getTime() + value.minutes * 60000) : null
      });
    } catch (e) { return null; }
  }

  function write(workspace, value) {
    fs.mkdirSync(dir, { recursive: true });
    const record = Object.assign({}, value);
    delete record.file; delete record.start; delete record.end;
    const file = fileFor(workspace);
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', 'utf8');
    fs.renameSync(temporary, file);
    /* 主办方落盘成功即已接收；镜像失败只影响选手读表，不能触发重新封存。 */
    try { clock.write(workspace, record); }
    catch (e) { console.warn('  工作区时钟镜像写入失败：' + e.message); }
    return file;
  }

  return Object.assign({}, clock, { read, write });
}

module.exports = { create };
