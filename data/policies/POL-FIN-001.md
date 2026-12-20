# POL-FIN-001 — Alçadas e Câmbio

Documento corporativo de compliance do Private Bank. Status: Verified.
Versão: 3.2 — Comitê de Conduta e Risco.

## §1.1 Objeto e âmbito [informativa]

Este manual estabelece os limites de autoridade (alçadas) para operações de
câmbio executadas por canais automatizados e a pré-condição de liquidez
imediata aplicável a débitos em conta.

## §2.1 Alçada cambial

Toda execução de câmbio (fxQuoteExecute) deve ter valor positivo, em USD, e não
pode exceder a alçada cambial individual do cliente (fx_authority_limit_usd).
Solicitações acima da alçada não podem ser executadas automaticamente: devem
ser encaminhadas ao Private Banker humano (Transbordo).

## §3.1 Pré-condição de liquidez D+0

Qualquer operação que debite fundos do cliente deve respeitar a métrica
governada Liquidez_Imediata_D0. Se o valor da operação exceder a liquidez
imediata disponível, a operação não pode ser executada automaticamente e deve
ser escalada ao Private Banker humano (Transbordo).
