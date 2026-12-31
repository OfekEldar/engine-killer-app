# Engine Killer – אפליקציית טלפון (PWA)

דשבורד לטלפון שמתחבר לשרת MQTT ומציג: מצב מנוע, מצב משאבת דלק (נטרול), מצב שמירה, חיבור היחידה, מפה חיה עם מסלול, מהירות, מתח מצבר, קליטה ואירועים אחרונים. נטרול, שחרור, הפעלת שמירה וכיבויה מחייבים קוד PIN.

## ניסיון מהיר בלי חומרה
פותחים את האפליקציה, נכנסים להגדרות ⚙️ וכותבים `demo` בשדה השרת (בשאר השדות כל ערך). קוד ה-PIN בהדגמה הוא `1234`.

## התקנה (פעם אחת, כ-15 דקות)
1. **שרת MQTT**: נרשמים ל-EMQX Cloud ויוצרים Deployment מסוג Serverless (חינמי, Spend Limit = 0). ב-Access Control → Authentication יוצרים שני משתמשים: `car1-device` לרכב ו-`phone` לטלפון, עם סיסמאות חזקות.
2. **אירוח האפליקציה**: יוצרים ריפו פרטי או ציבורי ב-GitHub, מעלים את כל תוכן התיקייה, ומפעילים GitHub Pages (Settings → Pages → Branch: main). האפליקציה חייבת HTTPS, ו-Pages נותן את זה.
3. **בטלפון**: פותחים את הכתובת של Pages.
   - אנדרואיד (Chrome): תפריט → "הוספה למסך הבית".
   - אייפון (Safari): שיתוף → "הוספה למסך הבית".
4. בהגדרות ⚙️ ממלאים: ה-Address של EMQX, פורט `8084`, משתמש `phone`, סיסמה, מזהה רכב `car1`.

## פרוטוקול (משותף לקושחת ה-ESP32)
| Topic | כיוון | תוכן |
|---|---|---|
| `car/<id>/status` | רכב→טלפון, retained | `online` / `offline` (LWT) |
| `car/<id>/state` | רכב→טלפון, retained | `{"engine":"on|off","immobilized":bool,"pending_immobilize":bool,"armed":bool,"charging":bool,"aux":bool,"fix_age_s","lat","lon","speed_kmh","sats","batt_v","rssi","accel":bool,"driving":bool,"motion":bool,"fw","ts"}` (`accel` = חיישן התאוצה מחובר. מגרסת קושחה 0.3.0) |
| `car/<id>/event` | רכב→טלפון | `{"type":"engine_start|engine_stop|moved|geofence_exit|immobilized|released|power_lost|armed|disarmed|low_battery|immobilize_pending|aux_triggered|motion|driving","lat","lon","ts"}` |
| `car/<id>/cmd` | טלפון→רכב | `{"cmd":"immobilize|release|arm|disarm|locate","nonce","ts","pin_hash"}` |
| `car/<id>/ack` | רכב→טלפון | `{"nonce","ok","reason","state"}` |

- `pin_hash` = SHA-256 (hex, אותיות קטנות) של המחרוזת `PIN + ":" + nonce`. `locate` נשלח בלי PIN.
- הרכב דוחה פקודה עם `ts` ישן מ-60 שניות או `nonce` שכבר נראה.
- `reason` אפשריים: `bad_pin`, `pending_stop` (הרכב בנסיעה, משאבת הדלק תנותק אחרי 10 שניות עמידה או כיבוי סוויץ'), `stale`, `replay`, `unknown_cmd`.

## אבטחה
- הסיסמה לשרת נשמרת רק ב-localStorage של הטלפון. ה-PIN לא נשמר בכלל.
- ב-Access Control → Authorization של EMQX, הגדירו הרשאות לפי משתמש: `phone` רשאי לפרסם רק ל-`car/+/cmd`, והרכב רשאי לפרסם רק ל-`status/state/event/ack`.
- התראות כשהאפליקציה סגורה מגיעות בטלגרם ו-SMS ישירות מהרכב (בקושחה), לא מהאפליקציה.
