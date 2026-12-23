# Motor de disponibilidade de agenda

## Contexto

Quando um paciente pergunta "tem horário na quinta?", alguém precisa responder com os horários
que **de fato** podem ser marcados. Parece simples até aparecerem o horário de almoço, o feriado,
a consulta que já está marcada, a antecedência mínima e o fuso horário.

Seu trabalho é construir o motor que responde essa pergunta, e a API que marca a consulta sem
deixar dois pacientes ficarem com o mesmo horário.

## Regras

Uma **clínica** tem:

- fuso horário (ex.: `America/Sao_Paulo`)
- antecedência mínima para marcar, em minutos (ex.: 120 → não dá para marcar para daqui a 1h)
- horizonte, em dias (ex.: 60 → não dá para marcar para daqui a 3 meses)
- datas bloqueadas da clínica inteira (feriado, recesso)

Um **profissional** tem:

- horário de trabalho por dia da semana, com um ou mais intervalos
  (ex.: segunda `08:00–12:00` e `14:00–18:00`; domingo sem atendimento)
- duração padrão da consulta, em minutos (ex.: 30)
- datas bloqueadas próprias (férias, congresso)

Um bloqueio pode ser o dia inteiro ou só um trecho do dia:

```json
{ "from": "2027-02-15", "to": "2027-02-17", "reason": "Carnaval" }
{ "from": "2027-03-10", "to": "2027-03-10", "start": "14:00", "end": "16:00", "reason": "Reunião" }
```

Um horário é **livre** quando:

1. respeita a antecedência mínima e o horizonte
2. a consulta inteira (início + duração) cabe dentro de um intervalo de trabalho
3. não esbarra em nenhum bloqueio da clínica nem do profissional
4. não se sobrepõe a outra consulta marcada (cancelada não conta)

Quando um horário não é livre, a API deve dizer **por quê**
("fora do horário de atendimento", "data indisponível: Carnaval", "horário já ocupado"…).

## Entregáveis

- [x] Servidor HTTP
- [x] `GET /professionals/:id/availability?from=2027-03-01&to=2027-03-07` → horários livres,
      agrupados por dia, no fuso da clínica
- [x] `POST /appointments` → marca uma consulta, ou recusa com o motivo
- [x] `DELETE /appointments/:id` → cancela (o horário volta a ficar livre)
- [x] Banco de dados (Postgres, SQLite ou outro), com seed de uma clínica e dois profissionais fictícios
- [x] Testes das regras, incluindo:
  - consulta que começa dentro do expediente mas termina depois dele
  - bloqueio de meio período
  - consulta cancelada liberando o horário
  - antecedência mínima e horizonte (dica: não use o relógio de verdade nos testes)

## Bônus

- [x] **Concorrência:** dois pedidos simultâneos para o mesmo horário → só um marca. Prove com
      um teste que dispara os dois ao mesmo tempo. Explique no README a estratégia escolhida
      (constraint, lock, transação serializável…)
- [x] Serviços com durações diferentes (consulta de 30 min, retorno de 15 min, procedimento de 60 min)
- [x] Documentação da API (OpenAPI/Swagger ou coleção do Postman/Insomnia)

## Hard core

- [x] Fuso horário de verdade: teste com uma clínica em `America/Manaus` e um servidor em UTC,
      e com um país que tem horário de verão
- [x] Encaixe: permitir que a clínica marque fora das regras, de forma explícita e registrada

## O que avaliamos

- Regras corretas nos casos de borda
- Separação entre regra de negócio (função pura, testável) e HTTP/banco
- Como você lida com datas e fuso horário
- Estratégia contra marcação dupla
