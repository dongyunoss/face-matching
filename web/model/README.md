# 분류 모델 넣는 곳

학습된 모델 파일을 이 폴더에 넣으면 웹과 안드로이드 앱이 자동으로 사용해요.
파일이 없으면 노란 배너와 함께 임시(가짜) 결과가 나와요.

아래 둘 중 하나만 있으면 돼요. 둘 다 있으면 위의 것을 써요.

| 파일 이름 | 만드는 방법 |
|---|---|
| `face_type.onnx` | `python training/export_onnx.py --ckpt results/finetune_f100/model.pt` |
| `face_type_probabilities.onnx` | 확률 출력용 노트북을 Colab에서 실행해 받은 `app_model_probabilities.zip` 안의 파일 |

- `model.pt`는 그대로는 쓸 수 없어요. 위 방법으로 `.onnx`로 바꿔야 해요.
- 입력·출력 이름은 달라도 돼요. 앱이 모델에 적힌 이름을 읽어서 써요.
- 확률을 내는 모델과 점수(logits)를 내는 모델 모두 받아요. 점수일 때만 앱이 softmax를 한 번 적용해요.
- 출력은 10개여야 하고, 순서는 `training/common.py`의 `CLASSES`와 같아야 해요.
- `meta.json`, `probabilities_meta.json`은 참고용이에요. 없어도 동작해요.
- 안드로이드 앱은 `npm run sync` 뒤에 다시 빌드하면 모델이 앱 안에 들어가요.
