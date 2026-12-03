"""[재학습] 앱의 '만남 후 피드백'을 학습용 soft label 로 내보낸다.

앱에서 매칭된 두 사람이 만난 뒤 "동물상이 실제와 맞았나요?"에 답하면 Supabase 의 type_feedback 에 쌓인다.
이 스크립트는 그 답을 사람(target)별 투표로 합쳐서, 팀이 직접 라벨링한 것과 같은 형식의 라벨 파일을 만든다.

  - 대상: AI 개선용 사진 저장에 '동의한' 회원만 (profiles.train_consent = true, train-faces 저장소에 사진이 있음)
  - 한 사람의 답 -> 표
        맞아요   : AI 가 보여 준 동물상(ai_type)에 1표
        비슷해요 : AI 가 보여 준 동물상에 0.5표
        달랐어요 : 실제로 가까웠다고 고른 동물상(actual_type)에 1표
  - 답한 사람이 --min-votes 명(기본 2) 미만이면 제외
  - 사람을 알아볼 수 있는 id 는 남기지 않는다. 이미지 이름은 fb_<해시>.jpg

주의: '맞아요/비슷해요'는 AI 답을 본 뒤에 고른 답이라 AI 쪽으로 끌릴 수 있다 (그래서 '비슷해요'는 0.5표).
      피드백 라벨이 팀 라벨보다 훨씬 많아지면 AI 의 실수가 굳어질 수 있으니, 고정된 테스트 사진으로 비교하고 교체한다.

필요한 값 (환경 변수). service_role 키는 모든 데이터를 읽을 수 있으므로 웹 코드나 저장소에 절대 넣지 않는다.
    SUPABASE_URL          예) https://xxxx.supabase.co
    SUPABASE_SERVICE_KEY  Supabase 대시보드 -> Project Settings -> API -> service_role

실행 예 (Colab):
    import os; os.environ["SUPABASE_URL"] = "..."; os.environ["SUPABASE_SERVICE_KEY"] = "..."
    !python training/export_feedback.py --data-dir $DATA
    !python training/split_dataset.py --data-dir $DATA      # feedback_soft_labels.csv 를 학습(train)에만 자동으로 넣음
    !python training/train.py --data-dir $DATA --model finetune --frac 1.0

출력:
    <data-dir>/images/fb_xxxxxxxxxx.jpg ...     (팀 사진과 같은 폴더, 224x224)
    <data-dir>/feedback_soft_labels.csv         (soft_labels.csv 와 같은 형식: image, p_*, n_votes, hard)
"""
import argparse
import csv
import hashlib
import io
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

from common import CLASSES, DEFAULT_DATA_DIR, IMG_SIZE

VOTE_WEIGHT = {"match": 1.0, "similar": 0.5, "different": 1.0}
BUCKET = "train-faces"


def aggregate(feedback_rows, min_votes=2):
    """type_feedback 행들 -> {target_id: (클래스별 표 리스트, 답한 사람 수)}

    만난 적이 없거나(verdict 없음) 클래스 이름이 목록에 없는 답은 버린다.
    """
    votes = defaultdict(lambda: [0.0] * len(CLASSES))
    raters = defaultdict(set)
    for r in feedback_rows:
        verdict = r.get("verdict")
        if not r.get("met") or verdict not in VOTE_WEIGHT:
            continue
        label = r.get("actual_type") if verdict == "different" else r.get("ai_type")
        if label not in CLASSES:
            continue
        votes[r["target_id"]][CLASSES.index(label)] += VOTE_WEIGHT[verdict]
        raters[r["target_id"]].add(r["rater_id"])
    return {t: (v, len(raters[t])) for t, v in votes.items() if len(raters[t]) >= min_votes}


def label_row(image, votes, n_raters):
    """표 -> soft_labels.csv 한 줄. 동점이면 목록에서 먼저 나오는 클래스가 hard 가 된다 (merge_labels.py 와 같은 규칙)."""
    total = sum(votes)
    probs = [v / total for v in votes]
    hard = CLASSES[max(range(len(CLASSES)), key=lambda i: (probs[i], -i))]
    return [image] + [f"{p:.4f}" for p in probs] + [n_raters, hard]


def image_name(target_id):
    return "fb_" + hashlib.sha256(str(target_id).encode()).hexdigest()[:10] + ".jpg"


class Supabase:
    def __init__(self, url, key):
        self.url, self.key = url.rstrip("/"), key

    def _get(self, path):
        req = urllib.request.Request(self.url + path, headers={"apikey": self.key, "Authorization": f"Bearer {self.key}"})
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.read()

    def table(self, name, query):
        """표 전체를 1000줄씩 나눠 읽는다."""
        rows, offset = [], 0
        while True:
            page = json.loads(self._get(f"/rest/v1/{name}?{query}&limit=1000&offset={offset}"))
            rows += page
            if len(page) < 1000:
                return rows
            offset += 1000

    def face(self, user_id):
        return self._get(f"/storage/v1/object/{BUCKET}/{urllib.parse.quote(str(user_id))}.jpg")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR))
    ap.add_argument("--min-votes", type=int, default=2, help="답한 사람이 이 수 미만인 회원은 제외")
    args = ap.parse_args()
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        raise SystemExit("환경 변수 SUPABASE_URL, SUPABASE_SERVICE_KEY 를 먼저 설정하세요. (service_role 키는 저장소에 올리지 마세요)")

    from PIL import Image

    sb = Supabase(url, key)
    feedback = sb.table("type_feedback", "select=rater_id,target_id,met,verdict,ai_type,actual_type")
    consent = {r["id"] for r in sb.table("profiles", "select=id&train_consent=eq.true")}
    agg = aggregate(feedback, args.min_votes)
    print(f"피드백 {len(feedback)}건 -> 표가 {args.min_votes}명 이상 모인 회원 {len(agg)}명, 그중 사진 동의 {len(set(agg) & consent)}명")

    data_dir = Path(args.data_dir)
    (data_dir / "images").mkdir(parents=True, exist_ok=True)
    rows, missing = [], 0
    for target, (votes, n_raters) in sorted(agg.items()):
        if target not in consent:
            continue
        try:
            raw = sb.face(target)
        except urllib.error.HTTPError:
            missing += 1            # 동의는 했지만 사진을 지웠거나 아직 올리지 않음
            continue
        name = image_name(target)
        Image.open(io.BytesIO(raw)).convert("RGB").resize((IMG_SIZE, IMG_SIZE)).save(data_dir / "images" / name, quality=95)
        rows.append(label_row(name, votes, n_raters))

    out = data_dir / "feedback_soft_labels.csv"
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["image"] + [f"p_{c}" for c in CLASSES] + ["n_votes", "hard"])
        w.writerows(rows)
    print(f"저장: {out} ({len(rows)}장, 사진 없음 {missing}명)")
    print("다음: python training/split_dataset.py --data-dir <data-dir>  ->  train.py")


if __name__ == "__main__":
    main()
