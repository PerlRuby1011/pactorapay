// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice TEST ONLY: takes a 1% fee on every transfer.
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("FEE", "FEE") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @notice TEST ONLY: on outgoing transfers from `victim`, calls back into it with arbitrary calldata.
contract ReentrantToken is ERC20 {
    address public victim;
    bytes public payload;
    bool public attempted;
    bool public reentrySucceeded;

    constructor() ERC20("REENTER", "RE") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function arm(address victim_, bytes calldata payload_) external {
        victim = victim_;
        payload = payload_;
        attempted = false;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from == victim && victim != address(0) && !attempted) {
            attempted = true;
            (bool ok,) = victim.call(payload);
            reentrySucceeded = ok;
        }
    }
}
