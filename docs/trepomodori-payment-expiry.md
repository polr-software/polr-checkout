# Wdrożenie wygasania płatności w Trepomodori

Wydaj obie paczki POLR Checkout, zaktualizuj Trepomodori z wyłączonym `expiresIn`, a następnie wdróż politykę realizacji lub zwrotu i jeden ekran statusu. Włącz termin dla nowych zamówień dopiero po przejściu testów na środowisku testowym i wdrożeniu zmian na wszystkich instancjach.

## 1. Wydaj SDK

POLR Checkout pozostaje biblioteką serwerową. Zapisuje termin sesji, normalizuje statusy operatora i księguje zweryfikowaną wpłatę również po wygaśnięciu lub anulowaniu. Decyzję o realizacji i zleceniu zwrotu podejmuje Trepomodori. [Semantyka wygasania w POLR Checkout](../README.md#payment-session-expiry)

Przed wydaniem sprawdź oba spakowane moduły, testy integracyjne PostgreSQL i Neon HTTP w Workerze oraz wyścigi na granicy terminu, w tym zapis czekający na blokadę wiersza. Upewnij się, że adapter wskazuje na tę samą wersję 0.2.0 co rdzeń. Schemat z 0.1.0 ma już kolumnę `polr_order.expires_at` i obsługuje status `expired`. [Lista zmian SDK](../CHANGELOG.md#020)

## 2. Zaktualizuj Trepomodori z wyłączonym terminem

Zaktualizuj razem `@polr-software/checkout`, `@polr-software/przelewy24` i `bun.lock`. W `src/features/orders/server/polr-checkout.server.ts` pozostaw `defaults.timeLimit: 15` i pomiń `expiresIn`. Zachowaj konto i alias P24 oraz webhook `/polr/webhook/przelewy24`. Sprawdź typy po aktualizacji. Ręcznie tworzone wyniki i dane testowe wymagają pola `expiresAt`.

Nowa wersja respektuje zapisane `expires_at` od pierwszego odczytu. Przed aktualizacją sprawdź, czy wdrożenie ma schemat 0.1.0 i czy istnieją już rekordy z ustawionym terminem. Historyczny `NULL` oznacza sesję bez lokalnego terminu. Wiek zamówienia i konfiguracja timera P24 nie wystarczą do odtworzenia historycznego terminu. Nierozstrzygnięte przypadki uzgadniaj według identyfikatora u operatora i historii GoPOS.

## 3. Zapisuj decyzję o realizacji lub zwrocie

Dziś `paid-fulfillment.server.ts` przejmuje poszczególne operacje GoPOS przez warunkowe zmiany statusu. Nie wybiera automatycznego zwrotu. `fulfillPaidOrder` kończy pracę w stanie `attention`, a `retryPaidOrderFulfillment` wywołuje tę samą funkcję. Zwrot w `panel-orders.server.ts` ma oddzielną ścieżkę, która może ominąć blokady realizacji. Użyj jednej decyzji zapisanej w bazie dla hooka, zadania uzgadniającego i akcji panelu.

Termin dotyczy potwierdzenia przez POLR. Porównuj zapisane daty po stronie serwera. Opóźniony webhook może opisywać wpłatę, którą bank pobrał przed terminem.

```ts
const confirmedAfterDeadline =
  order.paidAt !== null &&
  order.expiresAt !== null &&
  order.paidAt.getTime() >= order.expiresAt.getTime();
```

Wykorzystaj istniejący rekord `order_fulfillment`. Powiąż go z identyfikatorem POLR i zapisaną referencją GoPOS. Przy przejęciu operacji sprawdzaj aktualny stan płatności, tożsamość transakcji, oczekiwaną kwotę i walutę, saldo, zwroty w toku oraz zwrot operatorski. Użyj warunkowego zapisu, który pozwala przejąć tylko jedną ścieżkę. Powtórzenie hooka ma odczytać istniejącą decyzję i bezpiecznie wznowić pracę.

| Sytuacja przed rozpoczęciem realizacji                                                                                | Decyzja                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Zweryfikowana wpłata na czas, zamówienie nadal kwalifikuje się do realizacji i całe wymagane saldo jest dostępne      | Przejmij realizację. Sprawdź aktualną dostępność zapisanego terminu lub możliwość realizacji „jak najszybciej”.               |
| Wpłata potwierdzona po upływie terminu, po anulowaniu lub do zamówienia, którego restauracja nie może już zrealizować | Przejmij zwrot, jeśli transakcja i saldo się zgadzają oraz można wykluczyć rozpoczętą realizację. Zachowaj przyczynę decyzji. |
| Brak powiązania, niespójny stan płatności albo niejednoznaczny wynik GoPOS lub zwrotu                                 | Uzgodnij wynik. Skieruj sprawę do obsługi, jeśli rozstrzygnięcie wymaga potwierdzenia przez pracownika lub operatora.         |

Przy realizacji zachowaj oddzielne blokady dla utworzenia i opłacenia zamówienia GoPOS. Po przerwaniu operacji w `processing` lub `paying` ustal wynik po zapisanym ID lub referencji. Zanim ponowisz zapis, potwierdź, że poprzedni wykonawca zakończył pracę i że operacja nie dotarła do GoPOS. Obecne wyszukiwanie obejmuje tylko 100 najnowszych zamówień. Brak wyniku na tej liście pozostawia operację nierozstrzygniętą.

Przed uznaniem zamówienia GoPOS za opłacone sprawdź referencję, kwotę, walutę i stan zamówienia. Jeśli GoPOS udostępnia identyfikatory transakcji, porównaj je z wysłanymi `external_id` i `reference_id`. Zgodne saldo przy statusie `PAID` potwierdza kwotę. Tożsamość płatności wymaga osobnego sprawdzenia, gdy możliwe są sprzeczne rozliczenia. Wyjaśnij je przed ponowieniem GoPOS lub zleceniem zwrotu.

Gdy aplikacja wybierze zwrot, zapisz decyzję i stały klucz przed wywołaniem `refundOrder({ id, amount: "remaining", idempotencyKey, reason })`. Zachowaj klucz i argumenty przy każdym ponowieniu. Powiąż zwrot z decyzją po `refundId`. W przypadku utraty odpowiedzi odzyskaj istniejący zwrot. `OPERATION_BUSY` wymaga sprawdzenia zwrotu w toku.

Przed wysyłką ponownie sprawdź aktualne saldo i stan realizacji. Zwrot operatorski wyklucza kolejne zlecenie. Gdy operator rozliczył zmianę poza aplikacją, uzgodnij ją z lokalnymi danymi. Zwrot już zrealizowanego zamówienia pozostaw obsłudze po sprawdzeniu stanu w GoPOS.

Stan `pending` oznacza zwrot w toku. Pokaż zakończenie dopiero po potwierdzonym `completed` lub rozpoznanym zwrocie operatorskim. Po `rejected` skieruj sprawę do obsługi. Zachowaj osobne informacje o pełnym i częściowym zwrocie. W panelu pokaż przyczynę blokady, kwotę, czas potwierdzenia, termin, dane zwrotu i powiązanie z GoPOS. Akcja uprawnionego pracownika powinna używać tych samych warunków przejęcia co automat.

## 4. Uzgadniaj płatności i operacje w tle

Traktuj podpisany webhook jako podstawową ścieżkę. Hook `orderPaid` może zakończyć się po trwałym zapisaniu decyzji, którą zadanie w tle potrafi wznowić. Jeśli zapis się nie powiedzie, zgłoś błąd z hooka, aby POLR mógł ponowić dostarczenie. Zwrot aktualizuj z webhooka, wyniku `refundOrder()` lub kontrolowanego `syncRefund()`.

Dodaj jedno okresowe zadanie serwerowe w istniejącym Cloudflare Workerze. Aktualna konfiguracja `wrangler.jsonc` nie ma harmonogramu. W ograniczonych partiach wznawiaj zapisane decyzje, zaległe hooki i nieukończone operacje. Używaj `syncOrder()` dla wybranych nierozstrzygniętych prób, w tym niedawno wygasłych lub anulowanych, oraz `syncRefund()` dla zwrotów bez potwierdzenia. Ustal odstępy i okno automatycznego uzgadniania. Po tym oknie zachowaj możliwość uzgodnienia po ID i obsługę późnego webhooka.

`syncOrder()` i `syncRefund()` mogą wysłać operację zapisaną jako `ready` oraz wykonać hooki. Przekazuj `confirmedUnsentAttempt` dopiero po potwierdzeniu, że poprzedni wykonawca nie może już wysłać żądania i że operator go nie przyjął. Timeout i chwilowo pusty wynik odczytu nie stanowią takiego potwierdzenia. Przeglądarka klienta może pozostać zamknięta podczas całego uzgadniania.

## 5. Zastąp oba wyniki jednym ekranem

Dodaj `/zamowienie/status?token=…`. Trasy `sukces.tsx` i `blad.tsx` powinny przekierowywać na ten ekran z tym samym tokenem. Zmień `returnUrl` dla nowych sesji oraz odnośniki i nawigację w `order-summary.tsx`. Stare przekierowania zachowują zgodność z adresami zapisanymi podczas rejestracji u P24.

W `src/features/orders/` połącz początkowy odczyt i polling wokół tego samego modelu statusu. Dziś `getPolrOrderInitialData` czyta `getOrder()`, ale `usePaymentPolling` wywołuje `syncOrderPaymentStatus`, które uruchamia `syncOrder()`. Loader i polling mają czytać lokalne dane przez `getOrder()` oraz lokalny stan realizacji i zwrotów. Zwróć tylko dane potrzebne klientowi, zachowaj `noindex` i pomiń współdzielony cache dla widoku po tokenie.

Ekran aktualizuje się przez odpytywanie lokalnego stanu. Ogranicz częstotliwość i czas odpytywania, wstrzymaj je w ukrytej karcie i odśwież stan po powrocie. Po przejściowym błędzie zachowaj ostatni potwierdzony widok. Przycisk **Sprawdź płatność** może zlecić kontrolowane uzgodnienie tej samej sesji z limitem częstotliwości. Zwykłe odświeżenie ekranu odczytuje lokalny stan.

| Stan                                       | Co pokazuje ekran                                                                                                                            |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Oczekiwanie na potwierdzenie               | Bieżący etap i powrót do P24, dopóki serwer zwraca link do otwartej sesji. Ukryj link również w już otwartej karcie po upływie `expiresAt`.  |
| Wygasła lub anulowana sesja                | Termin minął lub zamówienie anulowano. Pokaż możliwość sprawdzenia tej samej płatności. Następny odczyt może ujawnić wpłatę i zmienić widok. |
| Wpłata potwierdzona, GoPOS w toku          | Potwierdź wpłatę i wskaż przekazywanie zamówienia restauracji.                                                                               |
| GoPOS potwierdził przyjęcie i płatność     | Pokaż przyjęcie zamówienia i, gdy ma zastosowanie, zapisany termin odbioru lub dostawy.                                                      |
| Zwrot do wysłania, w toku lub potwierdzony | Pokaż aktualny etap i rozróżnij pełny zwrot, częściowy zwrot oraz zwrot operatora.                                                           |
| Operacja wymaga wyjaśnienia                | Pokaż, który etap jest potwierdzony. Udostępnij kontakt z restauracją.                                                                       |
| Definitywny błąd lub brak zamówienia       | Podaj właściwy komunikat. Błąd odczytu i sam timeout nie potwierdzają nieudanej płatności.                                                   |

`isFailedPaymentStatus`, `usePaymentPolling` i `blad.tsx` traktują dziś `expired` jak błąd, kończą próbę i odtwarzają koszyk. Zachowaj dostęp do pierwotnego tokenu po wygaśnięciu. Odtworzenie koszyka i rozpoczęcie nowej próby wymagają świadomej decyzji klienta. Powiąż `finishOnlineAttempt`, `finishCheckoutCart` i kopię koszyka z właściwą próbą, tak aby późna wpłata za starsze zamówienie nie usunęła nowszego koszyka.

Zaadaptuj z autorskiego redesignu Polar układ etapów, stabilną kartę, wskaźnik bieżącego etapu i łagodne przejścia między stanami. Użyj istniejącego `PaymentResultCard`, Mantine, CSS Modules i kolorystyki Trepomodori. Zmieniaj widok po odczycie faktycznego stanu. Uwzględnij `prefers-reduced-motion` i ogłaszaj zmianę etapu czytnikom ekranu. [Demo redesignu](https://alanisavailable.com/polar#checkout) · [Źródło prezentacji etapów w `confirmation.tsx`](https://github.com/stylessh/alanisavailable/blob/main/src/products/polar/components/checkout/confirmation.tsx)

## 6. Przetestuj przed aktywacją

Uruchom testy checkoutu Trepomodori na odizolowanej bazie i przetestuj ekran z dwiema kartami. Przećwicz opóźnione dostarczenie webhooka i wznowienie operacji w tle bez otwartej strony klienta.

- Potwierdzenie przed terminem, dokładnie w chwili terminu i po upływie terminu. Uwzględnij anulowanie oraz niedostępny już termin realizacji.
- Powrót przez oba stare adresy, odświeżenie i powrót do ukrytej karty. Sprawdź zniknięcie linku, brak automatycznego resetu koszyka i przejście z wygaśnięcia do potwierdzonej wpłaty bez nawigacji.
- Ten sam klucz zamówienia podczas ponawiania. Sprawdź też historyczne zamówienie z `expiresAt: null`.
- Wyścig webhooka, zadania okresowego, ręcznego uzgodnienia i akcji panelu. Oczekuj jednej decyzji oraz co najwyżej jednego skutecznego zapisu na każdym etapie GoPOS i jednego zlecenia zwrotu dla tej decyzji.
- Utrata odpowiedzi po utworzeniu lub opłaceniu zamówienia GoPOS oraz po zleceniu zwrotu. Sprawdź potwierdzenie, odrzucenie, częściowy lub pełny zwrot, zwrot operatorski i zatrzymanie przy niejednoznacznym wyniku.
- Polling i otwarcie statusu nie powinny wywoływać P24. W panelu sprawdź statusy wygaśnięcia, realizacji i zwrotu oraz blokady akcji.

## 7. Włącz termin dla nowych zamówień

Po testach i wdrożeniu całej ścieżki ustaw `expiresIn: 15 * 60` w `getCheckout()` i usuń jawne `defaults.timeLimit: 15`. P24 wyliczy timer dla nowych sesji z pozostałego czasu lokalnego. Adapter zachowuje domyślne 15 minut dla sesji bez terminu. `waitForResult` nadal działa według ustawień P24. Wcześniej wydany link P24 może nadal pozwolić dokończyć wpłatę.

Jeśli trzeba wycofać aktywację, usuń `expiresIn`, aby przestać nadawać terminy nowym zamówieniom. Dla wystawionych sesji respektuj zapisane terminy i pozostaw obsługę webhooka, odzyskiwania, statusu i zwrotów.
