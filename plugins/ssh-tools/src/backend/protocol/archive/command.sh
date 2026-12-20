umask 077
unset TAR_OPTIONS ZIPOPT ZIP UNZIP UNZIPOPT ZIPINFO ZIPINFOOPT GZIP BZIP BZIP2 CDPATH
export LC_ALL=C.UTF-8
readline() { IFS= read -r "$1" || exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || exit 1; }
printf 'HELLO\n'
readline action
readline format
need mkdir
need rm
case "$format" in
 zip) need unzip
  if [ "$action" != extract ]; then need zip; fi ;;
 tar.gz|tar.bz2)
  need tar
  case "$(tar --version)" in *GNU*) ;; *) exit 1;; esac
  if [ "$format" = tar.gz ]; then need gzip; flag=z; else need bzip2; flag=j; fi ;;
 *) exit 1 ;;
esac
if [ "$action" = extract ]; then
 need cp
 case "$(cp --version)" in *GNU*) ;; *) exit 1;; esac
fi
printf 'READY\n'
readline stage
mkdir -- "$stage" || exit 1
cleanup() {
 trap - 0
 if [ "$stage" -ef . ]; then
  rm -rf -- "$stage" || exit 1
  exit 0
 fi
 exit 1
}
cd -P "$stage" || exit 1
trap cleanup 0
trap 'exit 1' HUP INT TERM
readline source
if [ "$action" = extract ]; then
 file="snapshot.$format"
 [ -f "$source" ] && [ ! -L "$source" ] || exit 1
 cp --reflink=auto --no-dereference -- "$source" "$file" </dev/null || exit 1
 [ -f "$file" ] && [ ! -L "$file" ] || exit 1
else
 file="packed.$format"
 printf '%s\n' "$source" >source || exit 1
 physical=$(cd -P "$source" && pwd -P) || exit 1
 while :; do
  readline name
  [ -n "$name" ] || break
  case "$stage/" in "${physical%/}/$name/"*) exit 1 ;; esac
  if [ "$format" = zip ]; then
   printf './%s\n' "$name" || exit 1
  else
   printf './%s\000' "$name" || exit 1
  fi
 done >inputs || exit 1
 if [ "$action" = protected ]; then
  printf 'PASSWORD\n'
  readline ack
  [ "$ack" = ok ] || exit 1
 else
  (
   cd -P "$source" || exit 1
   if [ "$format" = zip ]; then
    zip -q -y -r -nw -MM "$stage/$file" -@ <"$stage/inputs"
   else
    tar --checkpoint=64 --checkpoint-action=echo=NEXUS_RECORD:%u -c"$flag"f "$stage/$file" --hard-dereference --null -T "$stage/inputs" </dev/null
   fi
  ) >/dev/null || exit 1
 fi
 rm -- inputs source || exit 1
fi
printf 'LIST\n'
if [ "$format" = zip ]; then
 unzip -Z -l -T -h- -t- "$file" </dev/null || exit 1
else
 tar --numeric-owner --quoting-style=c -t"$flag"vf "$file" </dev/null || exit 1
fi
printf 'END\n'
readline ack
if [ "$action" = extract ]; then
 mkdir output || exit 1
 case "$ack" in
  protected)
   printf 'PASSWORD\n'
   readline ack
   [ "$ack" = ok ] || exit 1 ;;
  ok)
   if [ "$format" = zip ]; then
    unzip -qq -o "$file" -d output </dev/null >/dev/null || exit 1
   else
    tar --checkpoint=64 --checkpoint-action=echo=NEXUS_RECORD:%u --no-same-owner --no-same-permissions --no-overwrite-dir -x"$flag"f "$file" -C output </dev/null >/dev/null || exit 1
   fi ;;
  *) exit 1 ;;
 esac
 rm -- "$file" || exit 1
else
 [ "$ack" = ok ] || exit 1
fi
printf 'DONE\n'
readline release
