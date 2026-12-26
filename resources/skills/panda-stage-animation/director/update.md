# 更新时保住自己的修改

[返回导演学院](README.md)

应用版本和教材版次分开。先确认实际加载的技能目录，再看其中 `panda-stage-animation\director\README.md` 首行。学习技能 `panda-stage-director-study` 共用这份教材。若只装了学习入口，读安装目录 `resources\skills\panda-stage-animation\director\README.md`。个人副本不会随软件自动更新。

下面的 PowerShell 命令只读取两边的文档，列出本机缺少或内容不同的文件。填写实际安装目录，个人技能不在默认位置时也改 `$SkillHome`。安装版找不到某个入口时，先确认是不是打开了旧版目录。

```powershell
$InstallRoot = '把这里改为实际安装目录'
$SkillHome = Join-Path $HOME '.agents\skills'
foreach ($name in 'panda-stage-animation', 'panda-stage-director-study') {
    $source = Join-Path $InstallRoot "resources\skills\$name"
    if (!(Test-Path -LiteralPath $source)) { Write-Output "安装包没有 $name"; continue }
    $source = (Get-Item -LiteralPath $source).FullName
    Get-ChildItem -LiteralPath $source -File -Recurse -Filter '*.md' | ForEach-Object {
        $item = $_.FullName.Substring($source.Length + 1)
        $local = Join-Path $SkillHome "$name\$item"
        if (!(Test-Path -LiteralPath $local -PathType Leaf)) {
            Write-Output "本机缺少 $name\$item"
        } elseif ([IO.File]::ReadAllText($_.FullName).Replace("`r`n", "`n") -cne [IO.File]::ReadAllText($local).Replace("`r`n", "`n")) {
            Write-Output "请对照 $name\$item"
        }
    }
}
```

若未输出任何一行，安装包中的文档在本地都能找到且内容一致，仅在本地存在的额外文件不参与比较。若列出了差异，先把原目录完整备份到技能目录之外。把新版放入另一个空目录，逐项带回自己的文字及仅在本地存在的文件，核对后再切换。也可以保持原样，临时直接读安装包正文。切勿将私有审美和作品记录复制进公共知识包。重开会话，用“他怎么像早知道了”查一次课，确认实际加载的目录。
