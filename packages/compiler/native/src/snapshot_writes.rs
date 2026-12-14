//! Recognize writes to locally constructed owners' plain records and arrays.
use crate::{analysis::Index, owned_work::MUTATORS};
use oxc::{ast::ast::*, span::Span};

fn object_property<'a>(record: &'a ObjectExpression<'a>, name: &str) -> Option<&'a Expression<'a>> {
    for prop in record.properties.iter().rev() {
        let key = prop.key()?;
        if key.is_computed() {
            return None;
        }
        if key.static_name()? == name {
            return Some(&prop.as_property()?.value);
        }
    }
    None
}

fn find_destructured_key<'a>(
    pattern: &'a BindingPattern<'a>,
    target: oxc::syntax::symbol::SymbolId,
) -> Option<Vec<&'a str>> {
    match pattern {
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                if prop.key.is_computed() {
                    continue;
                }
                let name_str: &'a str = match &prop.key {
                    PropertyKey::StaticIdentifier(id) => id.name.as_str(),
                    PropertyKey::StringLiteral(s) => s.value.as_str()?,
                    _ => continue,
                };
                match &prop.value {
                    BindingPattern::BindingIdentifier(id) if id.symbol_id.get() == Some(target) => {
                        return Some(vec![name_str]);
                    }
                    other => {
                        if let Some(mut rest) = find_destructured_key(other, target) {
                            rest.insert(0, name_str);
                            return Some(rest);
                        }
                    }
                }
            }
            None
        }
        BindingPattern::AssignmentPattern(assign) => find_destructured_key(&assign.left, target),
        _ => None,
    }
}

fn resolve<'a>(index: &Index<'a, '_>, mut expr: &'a Expression<'a>) -> Option<&'a Expression<'a>> {
    // Bound alias chains, including cycles in invalid input.
    for _ in 0..32 {
        expr = expr.get_inner_expression();
        let Expression::Identifier(id) = expr else {
            return Some(expr);
        };
        let symbol = index.symbol(id)?;
        if !index.scoping.symbol_flags(symbol).is_const_variable()
            || !matches!(
                index.declarators.get(&symbol)?.id,
                BindingPattern::BindingIdentifier(_)
            )
        {
            return None;
        }
        expr = index.initializers.get(&symbol)?;
    }
    None
}

// Follow a snapshot read to its model literal. Stop at calls, opaque objects,
// unknown spreads, and unrecognized methods instead of guessing from names.
fn shape<'a>(
    index: &Index<'a, '_>,
    expr: &'a Expression<'a>,
    source: &str,
    depth: usize,
) -> Option<&'a Expression<'a>> {
    if depth == 0 {
        return None;
    }
    let inner = expr.get_inner_expression();
    if let Expression::Identifier(id) = inner
        && let Some(symbol) = index.symbol(id)
        && index.scoping.symbol_flags(symbol).is_const_variable()
        && let Some(decl) = index.declarators.get(&symbol)
        && !matches!(decl.id, BindingPattern::BindingIdentifier(_))
        && let Some(init) = decl.init.as_ref()
        && let Some(path) = find_destructured_key(&decl.id, symbol)
    {
        let mut current = shape(index, init, source, depth - 1)?;
        for key in path {
            let Expression::ObjectExpression(record) = current else {
                return None;
            };
            current = resolve(index, object_property(record, key)?)?;
        }
        return Some(current);
    }
    match resolve(index, expr)? {
        Expression::CallExpression(read) if read.arguments.is_empty() => {
            let method = read.callee.as_member_expression()?;
            let owner = match method.static_property_name()?.as_str()? {
                "read" => method.object(),
                "model" => {
                    let field = resolve(index, method.object())?.as_member_expression()?;
                    if field.static_property_name()? != "source" {
                        return None;
                    }
                    field.object()
                }
                _ => return None,
            };
            let Expression::CallExpression(make) = resolve(index, owner)? else {
                return None;
            };
            let Expression::Identifier(id) = make.callee.without_parentheses() else {
                return None;
            };
            let (module, path) = index.imports.get(&index.symbol(id)?)?;
            if module != source || path.as_slice() != ["modelOwner"] {
                return None;
            }
            resolve(index, make.arguments.first()?.as_expression()?)
        }
        expr => {
            let member = expr.as_member_expression()?;
            if let Some(name) = member.static_property_name() {
                let Expression::ObjectExpression(record) =
                    shape(index, member.object(), source, depth - 1)?
                else {
                    return None;
                };
                return resolve(index, object_property(record, name.as_str()?)?);
            }
            // Indexed access into an array field (e.g. `owner.read().rows[0].x = 2`)
            if let Expression::ArrayExpression(arr) =
                shape(index, member.object(), source, depth - 1)?
            {
                for elem in &arr.elements {
                    if let Some(e) = elem.as_expression() {
                        return resolve(index, e);
                    }
                }
            }
            None
        }
    }
}

pub fn check(index: &Index<'_, '_>, source: &str) -> Vec<Span> {
    let mut spans = vec![];
    for call in &index.calls {
        if let Some(method) = call.callee.as_member_expression()
            && method
                .static_property_name()
                .and_then(|name| name.as_str())
                .is_some_and(|name| MUTATORS.contains(&name))
            && matches!(
                shape(index, method.object(), source, 32),
                Some(Expression::ArrayExpression(_))
            )
        {
            spans.push(call.span);
        }
    }
    for assignment in &index.assignments {
        if let Some(member) = assignment.left.as_member_expression()
            && matches!(
                shape(index, member.object(), source, 32),
                Some(Expression::ObjectExpression(_) | Expression::ArrayExpression(_))
            )
        {
            spans.push(assignment.span);
        }
    }
    for update in &index.updates {
        if let Some(member) = update.argument.as_member_expression()
            && matches!(
                shape(index, member.object(), source, 32),
                Some(Expression::ObjectExpression(_) | Expression::ArrayExpression(_))
            )
        {
            spans.push(update.span);
        }
    }
    spans
}
