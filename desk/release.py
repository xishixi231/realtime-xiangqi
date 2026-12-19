import pathlib,zipfile,re
P=pathlib.Path
files=['办赛台.bat','arena/tools/intermission.js','desk/server.js','desk/index.html','desk/app.js','desk/使用说明.md','开赛提示词.md','.gitignore']
files += ['arena/'+x for x in """season.js ruleset.json index.html prompt.md clock.js start.js engine/xiangqi.js ui/app.js ui/lab.js ui/shell.js runner/jitter.js ui/render.js ui/audio.js replay/player.js replay/viewer.html docs/API.md docs/RULES.md docs/SANDBOX.md docs/TOURNAMENT.md tools/contest.js tools/session-store.js tools/halftime-backup.js tools/halftime-start.js tools/webbots.js pack/make-prompt.js pack/build.js pack/message.md pack/bases/hg.js pack/season6-base.json bots/example.js bots/sparring/BALANCE.md""".split()]
files += [
  "arena/runner/api.js",
  "arena/runner/bt.js",
  "arena/runner/cli.js",
  "arena/runner/clock.js",
  "arena/runner/env.js",
  "arena/runner/freeze.js",
  "arena/runner/ledger.js",
  "arena/runner/match.js",
  "arena/runner/sandbox.js",
  "arena/runner/spar.js",
  "arena/runner/spec.js",
  "arena/runner/tourney.js",
  "arena/runner/worker.js",
  "arena/bots/baseline/hunter.js",
  "arena/bots/sparring/6.1sol.js",
  "arena/bots/sparring/6.2astra.js",
  "arena/bots/sparring/6.2sol.js",
  "arena/bots/sparring/cannon.js",
  "arena/bots/sparring/car.js",
  "arena/bots/sparring/dsh2.js",
  "arena/bots/sparring/elephant.js",
  "arena/bots/sparring/raider2.js",
  "arena/bots/sparring/revive.js",
  "arena/bots/sparring/shield.js",
  "arena/bots/sparring/spawn.js",
  "arena/bots/sparring/swap.js",
  "arena/bots/sparring/swarm.js",
  "arena/bots/sparring/turtle.js",
  "arena/bots/sparring/wall.js"
]
# Only include the published competition snapshots, never live workspaces.
for i in range(1,7):
 d=P('history')/f'S{i}'
 files.extend([str(d/'README.md'),str(d/'games.csv')])
 files.extend(str(f) for f in sorted((d/'bots').glob('*/bot.js')))
with zipfile.ZipFile('办赛台-开源候选.zip','w',zipfile.ZIP_DEFLATED) as z:
 for f in files:
  data=P(f).read_bytes()
  assert not re.search(rb'(?i)sk-[a-z0-9_-]{16,}|api[_-]?key|bearer\s+[\w.-]{10,}|[a-z]:[\\/]+users[\\/]+(?!x[\\/])|-----BEGIN .*PRIVATE KEY',data),f
  if f=='开赛提示词.md':
   z.writestr(f,P('arena/pack/message.md').read_text(encoding='utf8').replace('{{NAME}}','<你的名字>'))
  elif f=='arena/season.js':
   z.writestr(f,data.replace(b'{number:6}',b'{number:1}'))
  else: z.write(f)
 z.writestr('arena/season.json','{"number":1}')
 z.write('README.md')
 for d in ['参赛','arena/results','arena/bots/submissions','arena/replay/samples']:z.mkdir(d)
print(len(files))
