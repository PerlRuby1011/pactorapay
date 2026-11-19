// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice LOCAL/TEST ONLY mock of tUSD8 (6 decimals). Never deployed to Aevum; the real tUSD8 is used there.
contract MockUSD8 is ERC20 {
    constructor() ERC20("MOCK tUSD8 (local only)", "mUSD8") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Open mint: acceptable only because this token is worthless and local-only.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
